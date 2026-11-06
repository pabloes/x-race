/**
 * The authoritative race room: one physics world, one fixed-rate tick loop, a per-player
 * input buffer, and the lobby settings the menu drives.
 *
 * Timing model
 * ------------
 * The server advances physics at exactly TICK_RATE with a constant dt and never
 * integrates with a variable frame time. Since protocol v4 it only simulates the bots: each
 * client simulates its own car on the same code and reports it (`st`) with its keys (`in`),
 * stamped with its local tick, which tracks the room's. The room judges those reports
 * (`ReportedCar`) and moves the car with a `fix` when it has to; the snapshot carries back
 * the tick of the last sample it accepted.
 *
 * Snapshots go out every TICKS_PER_SNAPSHOT ticks (30 Hz) with the server clock attached;
 * the client renders INTERPOLATION_DELAY_MS in the past so it is always interpolating
 * between two snapshots it already holds.
 *
 * Bots are full racers: same physics, same rules, same tick. They differ from a human
 * only in who simulates them: the room, for a bot; its own client, for a human, with the
 * same rules run on what it reports.
 */

import { RACE, TICK_DT, TICK_MS, TICKS_PER_SNAPSHOT, TICK_RATE } from '../../shared/constants'
import {
  checkpointsOf,
  isTrackId,
  TRACK_IDS,
  trackById,
  trackFingerprint,
  type Track,
  type TrackId,
  type Trigger
} from '../../shared/tracks'
import {
  encodeCar,
  type GameEvent,
  type PlayerInfo,
  type RaceMode,
  type RacePhase,
  type RaceState,
  type ServerMessage,
  type Standing,
  type VoteCount
} from '../../shared/protocol'
import { BOT_SKILLS, BotDriver } from './bot-driver'
import { CarSim } from './car-sim'
import { ReportedCar, type Fix } from './reported-car'
import { createWorld } from '../../shared/physics'
import type { PhysicsWorld } from '../../shared/physics/types'
import type { Participant, RaceRecord } from './stats'

export type Connection = {
  send(message: ServerMessage): void
  close(reason: string): void
}

const LOG_INPUT = process.env.LOG_INPUT === '1'

/** Round trips kept per player and race: one every 2 s, so this is an hour of racing. */
const MAX_RTT_SAMPLES = 1800

/** Median and 95th percentile of the round trips a player reported during the race. */
function rttSummary(samples?: number[]): Participant['rtt'] {
  if (!samples || samples.length === 0) return undefined
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  return { median: at(0.5), p95: at(0.95), samples: sorted.length }
}

type Bot = {
  id: number
  name: string
  car: CarSim
  connection: null
  driver: BotDriver
}

/** Anything that occupies a grid slot: a connected player or a bot. */
type Racer = Bot | Player

class Player {
  readonly connection: Connection
  readonly driver = null
  /**
   * Round trips the client reported with its pings, in ms, since the countdown began. The
   * client measures them anyway to keep its clock; here they only end up on the stats
   * page, so a client lying about them gains nothing.
   */
  readonly rtt: number[] = []
  ready = false
  /**
   * Watching rather than driving. A spectator keeps its connection, its snapshots and its
   * standings — it is in the room, just not on the grid — and its car is parked out of
   * the world until it asks to race again.
   */
  spectator = false

  constructor(
    readonly id: number,
    public name: string,
    connection: Connection,
    readonly car: ReportedCar,
    /** Signed-in wallet, when there is one. Guests drive without. */
    readonly address?: string
  ) {
    this.connection = connection
  }

  info(): PlayerInfo {
    return { id: this.id, name: this.name, ready: this.ready, bot: false, spectator: this.spectator }
  }
}

export class Room {
  /** Called when a race ends, with who was in it. The room keeps no history itself. */
  onRaceFinished: ((record: RaceRecord) => void) | null = null
  private readonly players = new Map<number, Player>()
  private readonly bots = new Map<number, Bot>()
  private nextId = 1
  private tick = 0
  private lastStepMs = 0
  private phase: RacePhase = 'lobby'
  private phaseEndsMs = 0
  private raceStartMs = 0
  private firstFinishMs = 0
  private events: GameEvent[] = []
  private standingsDirty = false
  private playersDirty = false

  // --- Lobby settings, owned by the menu ---
  private mode: RaceMode = 'solo'
  private botCount = 0
  private laps: number = RACE.laps
  /** Set by the START button; cleared when the countdown begins. */
  private startRequested = false
  /**
   * When the shared room's door closes, in server clock ms.
   *
   * Kept apart from `phaseEndsMs`, which is only what the HUD counts down: deriving the
   * window from that field meant clearing it on expiry, and a cleared timer looks exactly
   * like a timer that was never started, so the window re-armed itself every tick and
   * START was refused forever.
   */
  private joinWindowEndsMs = 0
  /** Each player's choice of circuit for the next race, counted at START. */
  private readonly votes = new Map<number, TrackId>()

  /** The circuit this room races on, its physics world, and its checkpoints in order. */
  private track: Track
  private world: PhysicsWorld
  private checkpoints: Trigger[]

  /**
   * @param tick the loop's tick now. A room is made when someone joins it, before it has
   * stepped, and the welcome carries its tick: from zero, a v4 client would start its clock
   * hours behind the room's, which it times laps in.
   */
  constructor(track: Track, tick = 0) {
    this.tick = tick
    this.track = track
    this.world = createWorld(track)
    this.checkpoints = checkpointsOf(track)
  }

  get playerCount(): number {
    return this.players.size
  }

  get currentTick(): number {
    return this.tick
  }

  get engineName(): string {
    return this.world.engineName
  }

  /** Everyone actually on the grid: spectators are in the room but not in the race. */
  private *racers(): Generator<Racer> {
    for (const p of this.players.values()) if (!p.spectator) yield p
    for (const b of this.bots.values()) yield b
  }

  private racerCount(): number {
    let count = this.bots.size
    for (const p of this.players.values()) if (!p.spectator) count++
    return count
  }

  // --- Membership ----------------------------------------------------------

  join(name: string, connection: Connection, nowMs: number, address?: string): Player | null {
    if (this.players.size >= RACE.maxPlayers) return null
    const id = this.nextId++
    const spawn = this.track.spawns[this.racerCount() % this.track.spawns.length]
    const car = new ReportedCar(id, name, spawn, this.track, (fix) => this.sendFix(player, fix))
    car.lapStartMs = nowMs
    // The door opens for the first arrival into an empty room, not for each one: later
    // arrivals join the window already running.
    if (this.players.size === 0 && this.phase === 'lobby') {
      this.joinWindowEndsMs = nowMs + RACE.joinWindowMs
    }
    const player: Player = new Player(id, name, connection, car, address)
    this.players.set(id, player)

    connection.send({
      t: 'welcome',
      id,
      tick: this.tick,
      now: nowMs,
      trackId: this.track.id,
      tracks: TRACK_IDS.map((track) => ({ id: track, fingerprint: trackFingerprint(trackById(track)) })),
      tickRate: TICK_RATE,
      snapshotRate: TICK_RATE / TICKS_PER_SNAPSHOT,
      players: this.playerInfos()
    })
    // The car is wherever the first fix puts it, after the welcome. Arriving while a race is
    // on makes you a spectator, not a car dropped onto a moving circuit two laps behind. The
    // grid slot comes with the next lobby, which is the same place everyone else gets theirs.
    if (this.phase !== 'lobby') this.park(player)
    else car.gridFix(spawn, this.tick)
    this.trimBots()
    this.events.push({ t: 'join', id, name })
    this.playersDirty = true
    this.standingsDirty = true
    return player
  }

  leave(id: number): void {
    const player = this.players.get(id)
    if (!player) return
    this.players.delete(id)
    this.votes.delete(id)
    this.events.push({ t: 'leave', id })
    this.playersDirty = true
    this.standingsDirty = true
    // With nobody left there is no race to be in the middle of, and no reason to keep
    // simulating a grid full of bots.
    if (this.players.size === 0) {
      this.setBotCount(0)
      this.phase = 'lobby'
      this.phaseEndsMs = 0
      this.startRequested = false
    }
  }

  // --- Lobby controls ------------------------------------------------------

  onInputs(id: number, inputs: unknown): void {
    this.players.get(id)?.car.onInputs(inputs, this.tick)
  }

  /** A client's report of its own car; checked as the room's ticks reach it. */
  onSamples(id: number, samples: unknown): void {
    this.players.get(id)?.car.onSamples(samples)
  }

  private sendFix(player: Player, fix: Fix): void {
    if (fix.reason === 'envelope') {
      const broken = Object.entries(player.car.infractions)
        .filter(([, n]) => n > 0)
        .map(([kind, n]) => `${kind}×${n}`)
        .join(' ')
      console.log(`[envelope] #${player.id} ${player.name} back to tick ${fix.tick} (${broken})`)
    }
    player.connection.send(fix)
  }

  onReady(id: number, ready: boolean): void {
    const player = this.players.get(id)
    if (!player) return
    player.ready = ready
    this.playersDirty = true
  }

  /** The client's own round-trip estimate, carried by its clock-sync ping. */
  onPing(id: number, rtt: unknown): void {
    const player = this.players.get(id)
    if (!player || typeof rtt !== 'number' || !Number.isFinite(rtt) || rtt < 0 || rtt > 10_000) return
    if (player.rtt.length < MAX_RTT_SAMPLES) player.rtt.push(Math.round(rtt))
  }

  /**
   * A player's choice of circuit: one per player, spectators included, each replacing the
   * last, and only in the lobby. An id this server does not know is ignored. There is no
   * reply; the count comes back in the next snapshot.
   */
  onVote(id: number, track: unknown): void {
    if (this.phase !== 'lobby' || !this.players.has(id) || !isTrackId(track)) return
    this.votes.set(id, track)
  }

  onRespawnRequest(id: number): void {
    this.players.get(id)?.car.requestRespawn()
  }

  /**
   * START: run the countdown, for everyone in this room.
   *
   * Ignored while the join window is still open, which is the only thing that window is
   * for: it stops a race starting on top of people who are still walking in.
   */
  onStartRequest(nowMs: number): void {
    if (this.phase !== 'lobby') return
    if (this.mode === 'multiplayer' && nowMs < this.joinWindowEndsMs) return
    this.startRequested = true
  }

  /**
   * SOLO ends immediately and resets the private grid. In multiplayer only this player
   * becomes a spectator, so leaving cannot interrupt everyone else's race.
   */
  onLeaveRace(id: number, nowMs: number): void {
    if (!this.players.has(id)) return
    if (this.mode === 'solo') {
      this.phase = 'lobby'
      this.phaseEndsMs = 0
      this.startRequested = false
      this.raceStartMs = 0
      this.firstFinishMs = 0
      this.votes.clear()
      for (const player of this.players.values()) {
        player.spectator = false
        player.ready = false
      }
      this.resetGrid(nowMs)
      this.playersDirty = true
      return
    }
    this.setSpectator(id, true, nowMs)
  }

  /**
   * Spectate or race.
   *
   * Asking to race mid-race does not drop a car onto a moving circuit: the flag is set
   * and the grid slot arrives with the next lobby, which is where everyone else's does.
   */
  onSpectate(id: number, spectate: boolean, nowMs: number): void {
    this.setSpectator(id, spectate, nowMs)
  }

  /** Takes a car off the circuit: out of the world, and its reports ignored until it is back. */
  private park(player: Player): void {
    player.spectator = true
    player.car.park(this.tick)
  }

  private setSpectator(id: number, spectate: boolean, nowMs: number): void {
    const player = this.players.get(id)
    if (!player || player.spectator === spectate) return
    player.spectator = spectate
    player.ready = false
    this.playersDirty = true
    this.standingsDirty = true
    if (spectate) {
      this.park(player)
      this.events.push({ t: 'leave', id })
      // Nobody left to race: end it rather than run a countdown for an empty grid.
      if (this.racerCount() === 0 && this.phase !== 'lobby') {
        this.phase = 'lobby'
        this.phaseEndsMs = 0
        this.startRequested = false
        this.votes.clear()
      }
    } else {
      this.events.push({ t: 'join', id, name: player.name })
      if (this.phase === 'lobby') this.resetGrid(nowMs)
      else player.car.gridFix(this.track.spawns[(this.racerCount() - 1) % this.track.spawns.length], this.tick)
    }
  }

  onMode(mode: RaceMode): void {
    if (mode !== 'solo' && mode !== 'multiplayer') return
    this.mode = mode
    // Switching mode clears the lobby timer so nothing starts unexpectedly.
    this.phaseEndsMs = 0
  }

  onBotCount(count: number): void {
    if (!Number.isFinite(count)) return
    this.setBotCount(Math.max(0, Math.min(RACE.maxBots, Math.floor(count))))
  }

  onLaps(laps: number): void {
    if (!Number.isFinite(laps)) return
    this.laps = Math.max(1, Math.min(9, Math.floor(laps)))
  }

  /** Adds or removes bots so the room has exactly `count` of them. */
  private setBotCount(count: number): void {
    this.botCount = count
    while (this.bots.size > count) this.removeLastBot()
    while (this.bots.size < count && this.racerCount() < this.track.spawns.length) {
      const id = this.nextId++
      const spawn = this.track.spawns[this.racerCount() % this.track.spawns.length]
      const index = this.bots.size
      const name = `BOT ${index + 1}`
      const car = new CarSim(id, name, this.world.createVehicle(spawn.pos, spawn.yaw), spawn, this.track)
      this.bots.set(id, {
        id,
        name,
        car,
        connection: null,
        driver: new BotDriver(BOT_SKILLS[index % BOT_SKILLS.length], this.track.centreline)
      })
      this.events.push({ t: 'join', id, name })
    }
    this.playersDirty = true
    this.standingsDirty = true
  }

  private removeLastBot(): void {
    const entries = [...this.bots.entries()]
    const last = entries[entries.length - 1]
    if (!last) return
    this.world.removeVehicle(last[1].car.vehicle)
    this.bots.delete(last[0])
    this.events.push({ t: 'leave', id: last[0] })
  }

  /** Drops bots that no longer fit once a human takes a grid slot. */
  private trimBots(): void {
    while (this.racerCount() > this.track.spawns.length && this.bots.size > 0) this.removeLastBot()
  }

  // --- Tick ----------------------------------------------------------------

  /**
   * Advances the simulation by exactly one fixed tick.
   *
   * The tick number comes from the loop rather than from a counter of its own, because
   * there is more than one room and the client stamps its inputs against the *clock*:
   * `serverNow / TICK_MS`. A room that started counting at zero when it was created would
   * see every input as tens of thousands of ticks in the future and throw them all away.
   */
  step(nowMs: number, tick: number, due = tick): void {
    this.tick = tick
    this.updatePhase(nowMs)
    const racing = this.phase === 'racing'
    // How long the room went without a step before this one, beyond the one tick between
    // steps: the process stalled, and what the clients sent meanwhile arrives all at once.
    const stalledTicks = this.lastStepMs > 0 ? Math.max(0, Math.floor((nowMs - this.lastStepMs) / TICK_MS) - 1) : 0
    this.lastStepMs = nowMs
    const clock = { tick: this.tick, due, stalledTicks, nowMs, racing }

    for (const racer of this.racers()) {
      let events: GameEvent[]
      if (racer instanceof Player) {
        events = racer.car.step(TICK_DT, clock)
        // Set LOG_INPUT=1 to see what each client is actually reporting. A real keyboard
        // reaching the scene runtime is the one link that cannot be exercised headlessly,
        // so this is how a "my car will not move" report gets diagnosed.
        if (LOG_INPUT && this.tick % 20 === 0) {
          const t = racer.car.totals
          console.log(
            `[report] #${racer.id} ${racer.name} ack=${racer.car.ack(this.tick)} (room ${this.tick}) ` +
              `accepted=${t.accepted} rejected=${t.rejected} stale=${t.stale} phase=${this.phase}`
          )
        }
      } else {
        racer.car.setInput(racing ? racer.driver.think(racer.car) : 0)
        events = racer.car.update(TICK_DT, nowMs, racing)
      }
      for (const e of events) {
        this.events.push(e)
        if (e.t === 'lap') {
          this.standingsDirty = true
          if (e.lap >= this.laps) this.finish(racer, nowMs)
        }
      }
    }

    this.world.step()
    this.updateRanks()

    if (this.tick % TICKS_PER_SNAPSHOT === 0) this.broadcastSnapshot(nowMs)
    if (this.events.length > 0) {
      const batch = this.events
      this.events = []
      this.broadcast({ t: 'ev', e: batch })
    }
    if (this.playersDirty) {
      this.playersDirty = false
      this.broadcast({ t: 'players', players: this.playerInfos() })
    }
    if (this.standingsDirty) {
      this.standingsDirty = false
      this.broadcast({ t: 'standings', standings: this.standings() })
    }
  }

  /** Hands the finished race to whoever is keeping the book, if anyone is. */
  private reportRace(racers: Racer[], nowMs: number): void {
    if (!this.onRaceFinished || racers.length === 0) return
    this.onRaceFinished({
      startedAt: Date.now() - Math.round(nowMs - this.raceStartMs),
      endedAt: Date.now(),
      mode: this.mode,
      track: this.track.base,
      laps: this.laps,
      participants: racers.map((r) => ({
        name: r.name,
        address: r instanceof Player ? r.address : undefined,
        rank: r.car.rank,
        laps: r.car.lap,
        bestLapMs: Math.round(r.car.bestLapMs),
        totalMs: r.car.finished ? Math.round(r.car.finishedAtMs - this.raceStartMs) : 0,
        score: r.car.score,
        finished: r.car.finished,
        bot: r.driver !== null,
        rtt: r instanceof Player ? rttSummary(r.rtt) : undefined,
        infractions: r instanceof Player ? r.car.infractionCount : undefined
      }))
    })
  }

  /**
   * The race time is the car's own: the room's clock for a bot, the client's ticks for a
   * human (see `ReportedCar`), and the finishing order goes by it, not by when the report
   * reached the room. Placed on the room's clock as if it had crossed then.
   */
  private finish(racer: Racer, nowMs: number): void {
    if (racer.car.finished) return
    const totalMs = racer.car.lapStartMs - racer.car.raceStartMs
    racer.car.finished = true
    racer.car.finishedAtMs = this.raceStartMs + totalMs
    let rank = 1
    for (const r of this.racers()) if (r !== racer && r.car.finished && r.car.finishedAtMs <= racer.car.finishedAtMs) rank++
    racer.car.rank = rank
    if (this.firstFinishMs === 0) this.firstFinishMs = nowMs
    this.events.push({ t: 'finish', id: racer.id, rank, totalMs })
    this.standingsDirty = true
  }

  private updatePhase(nowMs: number): void {
    switch (this.phase) {
      case 'lobby': {
        if (this.players.size === 0) {
          this.phaseEndsMs = 0
          this.startRequested = false
          return
        }
        if (this.startRequested) {
          this.beginRace(nowMs)
          return
        }
        // Nothing starts by itself. Multiplayer holds the door open for a while first;
        // solo is ready the moment its player is.
        this.phaseEndsMs =
          this.mode === 'multiplayer' && nowMs < this.joinWindowEndsMs ? this.joinWindowEndsMs : 0
        return
      }
      case 'countdown': {
        if (nowMs >= this.phaseEndsMs) {
          this.phase = 'racing'
          this.phaseEndsMs = 0
          this.raceStartMs = nowMs
          this.firstFinishMs = 0
          for (const r of this.racers()) r.car.startRace(nowMs, this.tick)
          this.events.push({ t: 'go' })
        }
        return
      }
      case 'racing': {
        const all = [...this.racers()]
        const allDone = all.length > 0 && all.every((r) => r.car.finished)
        const graceExpired = this.firstFinishMs > 0 && nowMs - this.firstFinishMs > RACE.finishGraceMs
        // A hard ceiling on the race, because the grace period only starts when somebody
        // finishes: a driver who never does would otherwise hold the room open forever,
        // and with one room that means nobody else gets a race.
        const outOfTime = nowMs - this.raceStartMs > RACE.maxRaceMs
        if (allDone || graceExpired || outOfTime || all.length === 0) {
          this.phase = 'finished'
          this.phaseEndsMs = nowMs + RACE.podiumMs
          this.events.push({ t: 'race-end', standings: this.standings() })
          this.reportRace(all, nowMs)
        }
        return
      }
      case 'finished': {
        if (nowMs >= this.phaseEndsMs) {
          this.phase = 'lobby'
          this.phaseEndsMs = 0
          this.startRequested = false
          // A fresh door for the next race, so the field can change between them.
          this.joinWindowEndsMs = nowMs + RACE.joinWindowMs
          for (const p of this.players.values()) p.ready = false
          this.votes.clear()
          this.resetGrid(nowMs)
          this.playersDirty = true
        }
        return
      }
    }
  }

  /**
   * START: count the vote, move the room to the winner and go straight to the countdown
   * with the cars on the new grid. The track event goes out before the phase does, so
   * every client can say which circuit it is, and whether a draw picked it, as the
   * countdown begins.
   */
  private beginRace(nowMs: number): void {
    const { track, votes, tie } = this.countVotes()
    this.votes.clear()
    if (track !== this.track.base) this.changeTrack(trackById(track))
    this.events.push({ t: 'track', track, votes, tie })
    this.beginCountdown(nowMs)
  }

  /** Most votes wins; nobody voting keeps the circuit; a draw is settled at random. */
  private countVotes(): { track: TrackId; votes: VoteCount; tie: boolean } {
    const votes = this.tally()
    let most = 0
    for (const id of TRACK_IDS) most = Math.max(most, votes[id] ?? 0)
    if (most === 0) return { track: this.track.base, votes, tie: false }
    const leaders = TRACK_IDS.filter((id) => votes[id] === most)
    // The only Math.random in the race, and it stays on the server: the clients learn the
    // result from the `track` event and never have to agree on a roll.
    const track = leaders[Math.floor(Math.random() * leaders.length)]
    return { track, votes, tie: leaders.length > 1 }
  }

  private tally(): VoteCount {
    const votes: VoteCount = {}
    for (const track of this.votes.values()) votes[track] = (votes[track] ?? 0) + 1
    return votes
  }

  /**
   * Moves the room to another circuit. A world's colliders are built once, so this is
   * a new world, and every car in the room — spectators' parked ones too — gets a chassis
   * in it. The caller puts the racers on the grid.
   */
  private changeTrack(track: Track): void {
    const old = this.world
    this.track = track
    this.checkpoints = checkpointsOf(track)
    this.world = createWorld(track)
    let slot = 0
    for (const player of this.players.values()) player.car.setTrack(track)
    for (const bot of this.bots.values()) {
      const spawn = track.spawns[slot++ % track.spawns.length]
      bot.car.setTrack(track, this.world.createVehicle(spawn.pos, spawn.yaw))
      bot.driver.follow(track.centreline)
    }
    old.dispose()
  }

  private beginCountdown(nowMs: number): void {
    this.phase = 'countdown'
    this.startRequested = false
    this.phaseEndsMs = nowMs + RACE.countdownMs
    for (const player of this.players.values()) player.rtt.length = 0
    this.resetGrid(nowMs)
    // The GO, in ticks, as the clients work it out from the countdown: the room goes on the
    // first tick at or past the countdown's end, which may round a tick either way.
    const go = this.tick + Math.ceil(RACE.countdownMs / TICK_MS)
    for (const player of this.players.values()) if (!player.spectator) player.car.armStart(go)
    this.events.push({ t: 'countdown', ms: RACE.countdownMs })
  }

  private resetGrid(nowMs: number): void {
    let slot = 0
    for (const racer of this.racers()) {
      const spawn = this.track.spawns[slot % this.track.spawns.length]
      if (racer instanceof Player) racer.car.resetForRace(spawn, nowMs, this.tick)
      else {
        racer.car.resetForRace(spawn, nowMs)
        racer.driver.reset()
      }
      slot++
    }
    this.standingsDirty = true
  }

  /**
   * Race position. Finished cars are ordered by their finishing time; everyone else by
   * how far round the lap they are, with the distance to their next checkpoint breaking
   * ties so two cars between the same pair of checkpoints still get a stable order.
   */
  private updateRanks(): void {
    const sorted = [...this.racers()].sort((a, b) => {
      if (a.car.finished !== b.car.finished) return a.car.finished ? -1 : 1
      if (a.car.finished && b.car.finished) return a.car.finishedAtMs - b.car.finishedAtMs
      const byProgress = b.car.progress() - a.car.progress()
      if (byProgress !== 0) return byProgress
      return this.distanceToNextCheckpoint(a) - this.distanceToNextCheckpoint(b)
    })
    sorted.forEach((r, i) => {
      r.car.rank = i + 1
    })
  }

  private distanceToNextCheckpoint(racer: Racer): number {
    const next = this.checkpoints[(racer.car.cp + 1) % this.checkpoints.length]
    const p = racer.car.position()
    return Math.hypot(next.pos.x - p.x, next.pos.y - p.y, next.pos.z - p.z)
  }

  private raceState(nowMs: number): RaceState {
    return {
      phase: this.phase,
      phaseMs: this.phaseEndsMs > 0 ? Math.max(0, Math.round(this.phaseEndsMs - nowMs)) : 0,
      timeMs: this.phase === 'racing' ? Math.round(nowMs - this.raceStartMs) : 0,
      laps: this.laps,
      mode: this.mode,
      bots: this.botCount,
      joining: this.mode === 'multiplayer' && this.phase === 'lobby' && this.phaseEndsMs > 0,
      track: this.track.base,
      votes: this.phase === 'lobby' ? this.tally() : {}
    }
  }

  private playerInfos(): PlayerInfo[] {
    const out: PlayerInfo[] = []
    for (const p of this.players.values()) out.push(p.info())
    for (const b of this.bots.values()) out.push({ id: b.id, name: b.name, ready: true, bot: true, spectator: false })
    return out
  }

  private standings(): Standing[] {
    return [...this.racers()]
      .map((r) => ({
        id: r.id,
        name: r.name,
        lap: r.car.lap,
        rank: r.car.rank,
        totalMs: r.car.finished ? Math.round(r.car.finishedAtMs - this.raceStartMs) : 0,
        bestLapMs: Math.round(r.car.bestLapMs),
        score: r.car.score,
        finished: r.car.finished
      }))
      .sort((a, b) => a.rank - b.rank)
  }

  private broadcastSnapshot(nowMs: number): void {
    const cars = [...this.racers()].map((r) => encodeCar(r.car.toState()))
    const race = this.raceState(nowMs)
    for (const player of this.players.values()) {
      player.connection.send({ t: 's', tick: this.tick, now: nowMs, cars, race, ack: player.car.ack(this.tick) })
    }
  }

  private broadcast(message: ServerMessage): void {
    for (const player of this.players.values()) player.connection.send(message)
  }
}
