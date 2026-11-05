/**
 * A human's car since protocol v4: simulated by its own client, reported here, judged here.
 *
 * The client runs the shared controller over its own world and sends its state at 30 Hz
 * (`st`) with its keys alongside (`in`), both stamped with its local tick. Nothing is
 * simulated for it on the server. What the server keeps is the last sample it accepted:
 * that is the car, for the snapshots and for the race rules in `RaceCar`, which run on the
 * samples as they would on a simulated car.
 *
 * Every sample is checked against the envelopes in `envelopes.ts` first (speed, continuity,
 * checkpoints, charge, clock; position is a respawn, not an infraction). A sample that breaks
 * one is an infraction and is not accepted, and a race with any infraction stays out of the
 * record book; three within five seconds and the server sends the car back to the last
 * accepted state with a `fix`. A `fix` is also how the server moves the car anywhere else:
 * onto the grid, out to the stands, back onto the circuit after a respawn.
 *
 * Times are the client's: a checkpoint is crossed at the tick where the straight line
 * between the two samples around it enters the trigger, interpolated, and laps are timed
 * from those ticks (lap one from the GO, see `startRace`). A sample at tick T is the car
 * after step T, which is where it starts step T + 1, so it is placed at (T + 1) ticks: the
 * same instant a bot's point test sees.
 *
 * Tricks and their points come from what the samples show, not from the client's word,
 * since a client can say anything about itself. The criteria are under `observe`.
 */

import { CHARGE, SNAPSHOT_RATE, TICK_DT, TICK_MS, TICK_RATE, TRICK } from '../../shared/constants'
import type { CarHappening } from '../../shared/car-controller'
import {
  clamp,
  quatConjugate,
  quatFromEulerDegrees,
  quatMultiply,
  quatRotate,
  vdot,
  type Quat,
  type Vec3
} from '../../shared/math'
import {
  CarFlag,
  decodeOwnState,
  hasBit,
  InputBit,
  OWN_FLAGS,
  WIRE_OWN_STATE_LENGTH,
  type CarState,
  type FixReason,
  type GameEvent,
  type OwnState,
  type ServerMessage
} from '../../shared/protocol'
import type { Track, Trigger } from '../../shared/tracks'
import { RaceCar } from './car-sim'
import { checkpointMinTicks, insideBox, MAX_REGEN_PER_SECOND, segmentEntry, TOLERANCE } from './envelopes'

const UP: Vec3 = { x: 0, y: 1, z: 0 }
const FORWARD: Vec3 = { x: 0, y: 0, z: 1 }
const TWO_PI = Math.PI * 2
/** Steps between two of the client's reports: it sends its state at the snapshot rate. */
const STEPS_PER_SAMPLE = TICK_RATE / SNAPSHOT_RATE
/** Where a spectator's car is kept: out of the world, where nothing can reach it. */
export const PARK_POS: Vec3 = { x: -200, y: -60, z: -200 }

export type Fix = Extract<ServerMessage, { t: 'fix' }>
export type Infraction = 'speed' | 'continuity' | 'checkpoint' | 'charge' | 'clock' | 'start'
/**
 * What the room tells the car every tick. `due` is the loop's tick by the wall clock, which
 * `tick` trails by a few while the loop catches up after a stall; `stalledTicks` is how long
 * the room had gone without a step before this one.
 */
export type RoomClock = { tick: number; due: number; stalledTicks: number; nowMs: number; racing: boolean }

type Sample = OwnState & {
  /** Room clock when the room first saw it waiting, in ms. */
  seenMs?: number
  /** How long the room had been stalled when it first saw it: see envelope 6. */
  stalled?: number
}

/** What the server has seen of the car across samples, for its points and its battery. */
type Watch = {
  /** Boost pad id to the client time its cooldown ends, as the controller keeps it. */
  padUntil: Map<string, number>
  /** The first ceiling run of the race has been scored. */
  ceilingScored: boolean
  /** The current inverted stretch has been seen inside the invert zone. */
  zoneSeen: boolean
  trick: { start: number; flip: boolean; nearInvert: boolean } | null
  air: { start: number; roll: number; pitch: number; cleared: Set<number> } | null
}

function freshWatch(): Watch {
  return { padUntil: new Map(), ceilingScored: false, zoneSeen: false, trick: null, air: null }
}

function copyWatch(w: Watch): Watch {
  return {
    padUntil: new Map(w.padUntil),
    ceilingScored: w.ceilingScored,
    zoneSeen: w.zoneSeen,
    trick: w.trick && { ...w.trick },
    air: w.air && { ...w.air, cleared: new Set(w.air.cleared) }
  }
}

/** LOG_INFRACTIONS=1 prints every sample the server turns down, and why. */
const LOG_INFRACTIONS = process.env.LOG_INFRACTIONS === '1'

const distance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const has = (s: OwnState, flag: CarFlag): boolean => (s.flags & flag) !== 0
const airborne = (s: OwnState): boolean => !has(s, CarFlag.Grounded)
/** The client time of a sample's state, or of a tick between two: see the header. */
const clientMs = (tick: number): number => (tick + 1) * TICK_MS

/** A wire sample the server can use: 19 finite numbers, a whole tick, a unit quaternion. */
function wellFormed(w: unknown): w is number[] {
  if (!Array.isArray(w) || w.length !== WIRE_OWN_STATE_LENGTH) return false
  for (const n of w) if (typeof n !== 'number' || !Number.isFinite(n)) return false
  if (!Number.isInteger(w[0])) return false
  const norm = Math.hypot(w[4], w[5], w[6], w[7])
  return norm > 0.9 && norm < 1.1
}

export class ReportedCar extends RaceCar {
  /** The last state accepted, or the state of the last fix. This is the car. */
  private state: OwnState
  /** Whether any sample has been accepted since the car joined. */
  private sampled = false
  /** A fix the client has not been seen to take yet; samples that do not follow it are from before. */
  private pending: OwnState | null = null
  /** The last fix, for `fixGraceTicks` after the client took it. */
  private grace: { state: OwnState; until: number } | null = null
  private queue: Sample[] = []
  /** Newest tick judged, accepted or not: the copy of it the next `st` repeats is not judged twice. */
  private judged = -1
  private readonly inputs = new Map<number, number>()
  private newestInput = -1
  /** Upper bound of the battery the car can legitimately have, as of the last accepted sample. */
  private ledger: number = CHARGE.initial
  /** Rewards credited lately, by the tick of the sample they came with: see `chargeBound`. */
  private credits: { tick: number; amount: number }[] = []
  private watch: Watch = freshWatch()
  /** Room clock of the infractions in the last `infractionWindowMs`. */
  private recent: number[] = []
  private parked = false
  /** The room tick of the GO: planned at the countdown, then the one the room went on. */
  private raceStartTick = Infinity
  /** Where the last grid fix put the car, which it keeps until the GO (envelope 7). */
  private gridPos: Vec3 | null = null
  /** Client tick (fractional) the last checkpoint was crossed at. */
  private lastCpTick = 0
  private lastSolid = 0
  private pads: Trigger[] = []
  private invertZones: Trigger[] = []
  private minTicks: number[] = []
  private solids: { pos: Vec3; size: Vec3; rot: [number, number, number] }[] = []

  /** Infractions this race, by envelope; any at all keeps the race out of the record book. */
  infractions: Record<Infraction, number> = { speed: 0, continuity: 0, checkpoint: 0, charge: 0, clock: 0, start: 0 }
  /** Set by an envelope fix this race. */
  invalid = false
  /** Since the car joined: how the samples fared and the fixes sent. */
  readonly totals = { accepted: 0, rejected: 0, stale: 0, malformed: 0, fixes: { grid: 0, respawn: 0, envelope: 0 } as Record<FixReason, number> }

  constructor(
    id: number,
    name: string,
    spawn: { pos: Vec3; yaw: number },
    track: Track,
    private readonly sendFix: (fix: Fix) => void
  ) {
    super(id, name, spawn, track)
    this.setTrack(track)
    this.state = this.stateAt(-1, spawn.pos, quatFromEulerDegrees(0, spawn.yaw, 0), { x: 0, y: 0, z: 0 }, CHARGE.initial)
  }

  get infractionCount(): number {
    let n = 0
    for (const k in this.infractions) n += this.infractions[k as Infraction]
    return n
  }

  /** The tick `ack` carries: the last accepted sample, or before the first, the newest keys. */
  ack(roomTick: number): number {
    return this.sampled ? this.state.tick : Math.min(this.newestInput, roomTick)
  }

  position(): Vec3 {
    return this.state.pos
  }

  setTrack(track: Track): void {
    this.setRulesTrack(track)
    this.pads = track.triggers.filter((t) => t.kind === 'boost')
    this.invertZones = track.triggers.filter((t) => t.kind === 'invert')
    this.minTicks = checkpointMinTicks(track)
    this.solids = [...track.surfaces, ...track.obstacles]
    this.lastSolid = 0
  }

  // --- What the room does to the car -------------------------------------------

  /** Back on the grid for a new race: progress, battery and record cleared, and a grid fix. */
  resetForRace(spawn: { pos: Vec3; yaw: number }, nowMs: number, roomTick: number): void {
    this.resetProgress(spawn, nowMs)
    this.parked = false
    this.raceStartTick = Infinity
    this.lastCpTick = 0
    this.watch = freshWatch()
    this.infractions = { speed: 0, continuity: 0, checkpoint: 0, charge: 0, clock: 0, start: 0 }
    this.invalid = false
    this.recent = []
    this.gridFix(spawn, roomTick, CHARGE.initial)
  }

  /** The countdown has begun: the car keeps to its slot until `goTick`, as the room plans it. */
  armStart(goTick: number): void {
    this.raceStartTick = goTick
  }

  /**
   * The GO, on the tick the room went to racing. Lap one is timed from it in the client's
   * clock, which is the room's: envelope 7 holds the car on its slot until then, so a clock
   * held back would only start the car late.
   */
  startRace(_nowMs: number, tick: number): void {
    this.raceStartTick = tick
    this.raceStartMs = tick * TICK_MS
    this.lapStartMs = this.raceStartMs
    this.lastCpTick = tick
  }

  /** Puts the car on `spawn` (joining, or back from the stands), keeping the race as it is. */
  gridFix(spawn: { pos: Vec3; yaw: number }, roomTick: number, charge = this.state.charge): void {
    this.parked = false
    this.gridPos = spawn.pos
    this.fix('grid', spawn.pos, quatFromEulerDegrees(0, spawn.yaw, 0), charge, roomTick)
  }

  /** To the stands: the car leaves the world and its samples are not read until it comes back. */
  park(roomTick: number): void {
    this.fix('grid', PARK_POS, quatFromEulerDegrees(0, 0, 0), this.state.charge, roomTick)
    this.parked = true
    this.queue = []
  }

  onInputs(wire: unknown, roomTick: number): void {
    if (!Array.isArray(wire)) return
    for (const input of wire) {
      if (!Array.isArray(input)) continue
      const [tick, bits] = input
      if (!Number.isInteger(tick) || !Number.isInteger(bits)) continue
      // Keys from long before the car, or far after the room's clock, are no use to anyone.
      if (tick <= this.state.tick - TICK_RATE || tick > roomTick + 2 * TICK_RATE) continue
      if (!this.inputs.has(tick)) this.inputs.set(tick, bits)
      if (tick > this.newestInput) this.newestInput = tick
    }
    if (this.inputs.size > TOLERANCE.maxKeptInputs) {
      const keep = this.state.tick - TICK_RATE
      for (const tick of this.inputs.keys()) if (tick < keep) this.inputs.delete(tick)
      while (this.inputs.size > TOLERANCE.maxKeptInputs) this.inputs.delete(this.inputs.keys().next().value!)
    }
  }

  onSamples(wire: unknown): void {
    if (!Array.isArray(wire) || this.parked) return
    for (const w of wire) {
      if (!wellFormed(w)) {
        this.totals.malformed++
        continue
      }
      const s = decodeOwnState(w)
      if (s.tick <= this.state.tick || s.tick <= this.judged || this.queue.some((q) => q.tick === s.tick)) continue
      this.queue.push({ ...s })
    }
    this.queue.sort((a, b) => a.tick - b.tick)
    if (this.queue.length > TOLERANCE.maxQueuedSamples) this.queue.splice(0, this.queue.length - TOLERANCE.maxQueuedSamples)
  }

  /**
   * One room tick: the respawn timer, then every sample whose keys have arrived (or that has
   * waited long enough for them), in tick order.
   */
  step(dt: number, clock: RoomClock): GameEvent[] {
    const events: GameEvent[] = []
    if (this.respawnMs > 0) {
      this.respawnMs -= dt * 1000
      if (this.respawnMs <= 0) {
        const spot = this.respawnSpot()
        events.push({ t: 'respawn', id: this.id })
        this.fix('respawn', spot.pos, quatFromEulerDegrees(0, spot.yaw, 0), this.state.charge, clock.due)
      }
    }
    while (this.queue.length > 0) {
      const s = this.queue[0]
      s.seenMs ??= clock.nowMs
      s.stalled ??= clock.stalledTicks
      if (this.newestInput < s.tick && clock.nowMs - s.seenMs < TOLERANCE.sampleWaitMs) break
      this.queue.shift()
      this.judged = Math.max(this.judged, s.tick)
      this.offer(s, clock, events)
    }
    return events
  }

  // --- Judging a sample --------------------------------------------------------

  private offer(s: Sample, clock: RoomClock, events: GameEvent[]): void {
    if (s.tick <= this.state.tick) {
      this.totals.stale++
      return
    }
    if (this.pending) {
      // Until a sample follows the fix, what arrives is the car from before the client took
      // it, still on the wire: not the car any more, and not an infraction either.
      if (!this.follows(this.pending, s)) {
        this.totals.stale++
        return
      }
      this.grace = { state: this.pending, until: clock.tick + TOLERANCE.fixGraceTicks }
      this.pending = null
    }

    let prev = this.state
    // Each envelope broken, with what broke it, for LOG_INFRACTIONS.
    const broken = new Map<Infraction, string>()
    if (!this.follows(prev, s)) {
      if (this.grace && clock.tick <= this.grace.until && this.follows(this.grace.state, s)) prev = this.grace.state
      else broken.set('continuity', `${distance(prev.pos, s.pos).toFixed(2)} m in ${s.tick - prev.tick} ticks`)
    }
    const dt = (s.tick - prev.tick) * TICK_DT

    // 1. Speed, and the vertical speed the air cannot give.
    const speed = Math.hypot(s.vel.x, s.vel.y, s.vel.z)
    if (speed > TOLERANCE.speedLimit) broken.set('speed', `${speed.toFixed(1)} m/s`)
    if (airborne(prev) && airborne(s)) {
      const climb = Math.max(prev.vel.y, 0) + TOLERANCE.airClimbAccel * dt + TOLERANCE.airClimbSlack
      if (s.vel.y > climb) broken.set('speed', `climbing ${s.vel.y.toFixed(1)} m/s in the air, from ${prev.vel.y.toFixed(1)}`)
    }
    if (has(s, CarFlag.Grounded) && !this.nearSolid(s.pos)) broken.set('speed', 'grounded on nothing')

    // 6. Clock: within a window of the loop's tick now, by the wall clock. Behind, the window
    // also stretches by however long the room was stalled when the sample reached it: what
    // a client sent during a stall of the server's arrives after it, all at once, and the
    // oldest of it is late through no fault of the client's.
    const lag = TOLERANCE.maxLagTicks + (s.stalled ?? 0)
    if (s.tick > clock.due + TOLERANCE.maxLeadTicks) broken.set('clock', `${s.tick - clock.due} ticks ahead`)
    if (s.tick < clock.due - lag) broken.set('clock', `${clock.due - s.tick} ticks behind`)

    // 7. The start: on the grid slot until the GO, give or take the tick the client may
    // round its own GO to.
    const g = this.gridPos
    if (g && Number.isFinite(this.raceStartTick) && s.tick < this.raceStartTick - TOLERANCE.startExemptTicks) {
      const off = Math.hypot(s.pos.x - g.x, s.pos.z - g.z)
      if (off > TOLERANCE.startDrift) broken.set('start', `${off.toFixed(2)} m off the grid ${this.raceStartTick - s.tick} ticks before the GO`)
    }

    // 5. Charge: what the battery can be at most, with what happened between the samples.
    const watch = copyWatch(this.watch)
    const seen = this.observe(prev, s, watch)
    const bound = this.chargeBound(prev, s, seen.credit)
    if (s.charge > bound + TOLERANCE.chargeSlack) broken.set('charge', `${s.charge.toFixed(3)} over ${bound.toFixed(3)}`)
    const bits = this.bitsAt(s.tick)
    if (has(s, CarFlag.Boosting) && !hasBit(bits, InputBit.Boost)) broken.set('charge', 'boosting without the key')
    if (has(s, CarFlag.Thrusting) && !hasBit(bits, InputBit.Thrust)) broken.set('charge', 'thrusting without the key')

    // 4. Checkpoints, in order, none sooner after the last than the line allows.
    const racing = clock.racing
    const crossed = this.crossings(prev, s, racing)
    if (crossed === null) broken.set('checkpoint', `checkpoint ${(this.cp + 1) % this.checkpoints.length} too soon`)

    if (broken.size > 0) {
      if (LOG_INFRACTIONS) {
        const what = [...broken].map(([kind, detail]) => `${kind}: ${detail}`).join('; ')
        console.log(`[infraction] #${this.id} ${this.name} tick ${s.tick} (room ${clock.tick}): ${what}`)
      }
      this.infraction(new Set(broken.keys()), clock)
      return
    }

    // Accepted: this is the car now.
    this.totals.accepted++
    this.state = s
    this.sampled = true
    if (seen.credit > 0) this.credits.push({ tick: s.tick, amount: seen.credit })
    this.credits = this.credits.filter((c) => c.tick > s.tick - TOLERANCE.creditCarryTicks)
    let carry = 0
    for (const c of this.credits) carry += c.amount
    this.ledger = Math.min(bound, s.charge + carry)
    this.watch = watch
    if (this.respawnMs > 0) return

    for (const h of seen.happenings) this.award(h, events)
    // The detectors' timers run on the time the sample covers, capped so the gap after a
    // fix or a stall cannot trip one by itself.
    const ruleDt = Math.min(dt, 0.25)
    const rot = s.rot
    this.recover(
      {
        pos: s.pos,
        up: quatRotate(rot, UP),
        linvel: s.vel,
        speed: vdot(s.vel, quatRotate(rot, FORWARD)),
        grounded: has(s, CarFlag.Grounded),
        inverted: has(s, CarFlag.Inverted),
        tricking: has(s, CarFlag.Tricking),
        throttle: racing && hasBit(bits, InputBit.Throttle),
        brake: racing && hasBit(bits, InputBit.Brake)
      },
      ruleDt,
      racing
    )
    // 3. Position: off the parcel, or too long in the air, is a respawn and nothing worse.
    const extent = this.track.extent
    if (s.pos.x < 0 || s.pos.z < 0 || s.pos.x > extent || s.pos.z > extent) this.requestRespawn()
    if (watch.air && (s.tick - watch.air.start) * TICK_MS > TOLERANCE.maxAirborneMs) this.requestRespawn()

    for (const c of crossed!) {
      this.passCheckpoint(c.next, clientMs(c.tick), events)
      this.lastCpTick = c.tick
    }
  }

  /** Envelope 2: no further from `prev` than the faster of the two speeds covers in the time between, plus a margin. */
  private follows(prev: OwnState, s: OwnState): boolean {
    const dt = (s.tick - prev.tick) * TICK_DT
    if (dt <= 0) return false
    const fastest = Math.max(Math.hypot(prev.vel.x, prev.vel.y, prev.vel.z), Math.hypot(s.vel.x, s.vel.y, s.vel.z))
    return distance(prev.pos, s.pos) <= fastest * dt + TOLERANCE.continuitySlack
  }

  /** Something solid within reach of the wheels, for a sample that says they touch it. */
  private nearSolid(pos: Vec3): boolean {
    const n = this.solids.length
    for (let offset = 0; offset < n; offset++) {
      const index = (this.lastSolid + offset) % n
      if (insideBox(pos, this.solids[index], TOLERANCE.groundReach)) {
        this.lastSolid = index
        return true
      }
    }
    return false
  }

  /** The keys the client says it drove tick `tick` with: the newest at or before it. */
  private bitsAt(tick: number): number {
    for (let t = tick; t > tick - TICK_RATE; t--) {
      const bits = this.inputs.get(t)
      if (bits !== undefined) return bits
    }
    return 0
  }

  /**
   * The charge ledger (envelope 5), from the last accepted battery to this sample's tick.
   *
   * An upper bound, so it only takes away what certainly went: a tick is boosting (or
   * thrusting) when the sample on that tick says so, or for a tick in between, when the
   * samples either side both do and they are a report apart. Every other tick earns the most
   * any driving can, a full drift. Rewards (`credit`) come on top, at the end of the stretch,
   * which with the bar capped at 1 is the generous order. After a sample is accepted the
   * ledger restarts from what it reported, so the slack never compounds: a cheat gets the
   * margin once, and the gap between a full drift and what it really did, no more. Rewards
   * from the last `creditCarryTicks` are carried over the restart: the server sees a pad a
   * little before the car's own test does, and the reward must still be there when it does.
   */
  private chargeBound(prev: OwnState, s: OwnState, credit: number): number {
    let bound = this.ledger
    const ticks = s.tick - prev.tick
    const close = ticks <= 3
    for (let i = 1; i <= Math.min(ticks, 600); i++) {
      const last = i === ticks
      const boosting = last ? has(s, CarFlag.Boosting) : close && has(prev, CarFlag.Boosting) && has(s, CarFlag.Boosting)
      const thrusting = last ? has(s, CarFlag.Thrusting) : close && has(prev, CarFlag.Thrusting) && has(s, CarFlag.Thrusting)
      if (boosting) bound -= CHARGE.drainPerSecond * TICK_DT
      if (thrusting) bound -= CHARGE.thrusterDrainPerSecond * TICK_DT
      if (!boosting && !thrusting) bound += MAX_REGEN_PER_SECOND * TICK_DT
      bound = clamp(bound, 0, 1)
    }
    return clamp(bound + credit, 0, 1)
  }

  /**
   * Checkpoints the segment from `prev` to `s` passes, in order, each at its interpolated
   * client tick. Null when one comes sooner after the last than the racing line allows.
   *
   * The car is taken to cover the segment at the faster of the two speeds, and to do it at
   * the end of the interval. Between two reports a step apart that is the straight line it
   * always was; across a skip forward it is what happened, since the client's car stood
   * still for the ticks it skipped and moved on the last step. Spread over the whole gap,
   * a stall just before the line would have put the crossing in the middle of it and taken
   * the stall off the lap.
   */
  private crossings(prev: OwnState, s: OwnState, racing: boolean): { next: number; tick: number }[] | null {
    const out: { next: number; tick: number }[] = []
    if (!racing || this.finished || this.respawnMs > 0) return out
    const span = s.tick - prev.tick
    const fastest = Math.max(Math.hypot(prev.vel.x, prev.vel.y, prev.vel.z), Math.hypot(s.vel.x, s.vel.y, s.vel.z))
    const travel = fastest > 0 ? distance(prev.pos, s.pos) / (fastest * TICK_DT) : span
    const moving = Math.min(span, Math.max(travel, STEPS_PER_SAMPLE))
    const n = this.checkpoints.length
    let cp = this.cp
    let total = this.cpTotal
    let last = this.lastCpTick
    let from = 0
    for (let k = 0; k < n && from <= 1; k++) {
      const next = (cp + 1) % n
      const a = from === 0 ? prev.pos : lerp3(prev.pos, s.pos, from)
      const entry = segmentEntry(a, s.pos, this.checkpoints[next])
      if (entry === null) break
      const t = from + entry * (1 - from)
      const tick = s.tick - (1 - t) * moving
      if (total >= 0 && tick - last < this.minTicks[cp]) return null
      out.push({ next, tick })
      cp = next
      total++
      last = tick
      from = t + 1e-6
    }
    return out
  }

  /**
   * What happened between two samples that the race scores or the battery is paid for,
   * as the server can see it, and the charge it may have earned (an upper bound). The
   * criteria, all from the samples and the keys:
   *
   * - Pads: the segment passes within `padMargin` of a boost pad, with the controller's 2 s
   *   cooldown per pad, in client time.
   * - Ceiling zone: `Inverted` rising and falling is entering and leaving it. The first exit
   *   of the race scores the ceiling run, but only if a sample of that inverted stretch was
   *   inside the zone, so a flag flipped on the start straight earns nothing.
   * - Scripted tricks: a stretch of `Tricking`. It pays the battery the most a trick pays
   *   (the ceiling's half roll) if it lasted a third of a second, the shortest there is. It
   *   scores a Barrel Roll only if it lasted half a second, was nowhere near the ceiling zone
   *   and the Flip key was down just before it started.
   * - Landings: `Grounded` after at least `minAirTimeMs` without it. The rotation in the air
   *   is summed from the turn between consecutive orientations, about the nose (rolls) and
   *   the side (flips), leaving out what a scripted trick turned; obstacles count when a
   *   sample is over one, as the controller counts them. Points as for a bot; the battery is
   *   paid a little generously (a rotation counts from 0.3 rad short of a full turn).
   */
  private observe(prev: OwnState, s: OwnState, w: Watch): { happenings: CarHappening[]; credit: number } {
    const happenings: CarHappening[] = []
    let credit = 0
    const span = s.tick - prev.tick

    for (const pad of this.pads) {
      const entry = segmentEntry(prev.pos, s.pos, pad, TOLERANCE.padMargin)
      if (entry === null) continue
      const at = clientMs(prev.tick + entry * span)
      if (at < (w.padUntil.get(pad.id) ?? -Infinity)) continue
      w.padUntil.set(pad.id, at + 2000)
      credit += CHARGE.padReward
      happenings.push({ t: 'pad' })
    }

    const inZone = this.invertZones.some((zone) => segmentEntry(prev.pos, s.pos, zone, 2) !== null)
    const wasInverted = has(prev, CarFlag.Inverted)
    const inverted = has(s, CarFlag.Inverted)
    if (inverted && inZone) w.zoneSeen = true
    if (inverted && !wasInverted) happenings.push({ t: 'invert', entered: true })
    if (!inverted && wasInverted) {
      happenings.push({ t: 'invert', entered: false })
      if (!w.ceilingScored && w.zoneSeen) {
        w.ceilingScored = true
        credit += CHARGE.invertReward
        happenings.push({ t: 'ceilingRun' })
      }
      w.zoneSeen = false
    }

    const tricking = has(s, CarFlag.Tricking)
    if (tricking && !w.trick) {
      w.trick = { start: s.tick, flip: this.flipNear(s.tick), nearInvert: inZone || inverted || wasInverted }
    } else if (tricking && w.trick && (inZone || inverted)) {
      w.trick.nearInvert = true
    } else if (!tricking && w.trick) {
      const ticks = s.tick - w.trick.start
      if (ticks >= 0.3 * TICK_RATE) credit += Math.max(CHARGE.trickReward, CHARGE.invertReward)
      if (ticks >= 0.5 * TICK_RATE && w.trick.flip && !w.trick.nearInvert) happenings.push({ t: 'trick', name: 'Barrel Roll' })
      w.trick = null
    }

    if (airborne(s)) {
      if (!w.air) w.air = { start: airborne(prev) ? prev.tick : prev.tick + 1, roll: 0, pitch: 0, cleared: new Set() }
      if (!has(prev, CarFlag.Tricking) && !tricking) {
        // The turn from one orientation to the next, in the car's own frame.
        let d: Quat = quatMultiply(quatConjugate(prev.rot), s.rot)
        if (d.w < 0) d = { x: -d.x, y: -d.y, z: -d.z, w: -d.w }
        const angle = 2 * Math.acos(clamp(d.w, -1, 1))
        const sin = Math.sqrt(Math.max(0, 1 - d.w * d.w))
        if (sin > 1e-6) {
          w.air.roll += (angle * d.z) / sin
          w.air.pitch += (angle * d.x) / sin
        }
      }
      const obstacles = this.track.obstacles
      for (let i = 0; i < obstacles.length; i++) {
        const o = obstacles[i]
        if (
          s.pos.y > o.pos.y + o.size.y / 2 &&
          Math.abs(s.pos.x - o.pos.x) < o.size.x / 2 + 1.2 &&
          Math.abs(s.pos.z - o.pos.z) < o.size.z / 2 + 1.2
        ) {
          w.air.cleared.add(i)
        }
      }
    } else if (w.air) {
      const airborneMs = (s.tick - w.air.start) * TICK_MS
      if (airborneMs >= TRICK.minAirTimeMs) {
        const rolls = Math.floor(Math.abs(w.air.roll) / TWO_PI)
        const flips = Math.floor(Math.abs(w.air.pitch) / TWO_PI)
        const generous = Math.floor((Math.abs(w.air.roll) + 0.3) / TWO_PI) + Math.floor((Math.abs(w.air.pitch) + 0.3) / TWO_PI)
        const cleared = w.air.cleared.size
        credit += CHARGE.trickReward * generous + CHARGE.obstacleReward * cleared
        happenings.push({ t: 'landing', airborneMs, rolls, flips, pitch: w.air.pitch, cleared })
      }
      w.air = null
    }
    return { happenings, credit }
  }

  /** The Flip key in the last two-thirds of a second up to `tick`: a barrel roll was asked for. */
  private flipNear(tick: number): boolean {
    for (let t = tick; t > tick - 40; t--) {
      const bits = this.inputs.get(t)
      if (bits !== undefined && hasBit(bits, InputBit.Flip)) return true
    }
    return false
  }

  private infraction(broken: Set<Infraction>, clock: RoomClock): void {
    this.totals.rejected++
    for (const kind of broken) this.infractions[kind]++
    this.recent = this.recent.filter((at) => clock.nowMs - at < TOLERANCE.infractionWindowMs)
    this.recent.push(clock.nowMs)
    if (this.recent.length >= TOLERANCE.infractionsForFix) {
      this.recent = []
      this.invalid = true
      const s = this.state
      this.fix('envelope', s.pos, s.rot, s.charge, clock.due, s)
    }
  }

  /**
   * Moves the car: sends the fix and makes its state the last accepted one, so the next
   * sample is measured from it. `fix.tick` is the room's tick now, also when the state is
   * an older sample (`envelope`): the client sets its clock from it, and a sample's own tick
   * would set it back by however old the sample is. Samples from before it are dropped.
   */
  private fix(reason: FixReason, pos: Vec3, rot: Quat, charge: number, roomTick: number, keep?: OwnState): void {
    const tick = Math.max(roomTick, this.state.tick)
    const state = keep ? { ...keep, tick } : this.stateAt(tick, pos, rot, { x: 0, y: 0, z: 0 }, charge)
    this.state = state
    this.pending = state
    this.grace = null
    this.ledger = state.charge
    this.credits = []
    this.watch.air = null
    this.watch.trick = null
    this.totals.fixes[reason]++
    this.sendFix({ t: 'fix', tick, pos: state.pos, rot: state.rot, vel: state.vel, charge: state.charge, reason })
  }

  private stateAt(tick: number, pos: Vec3, rot: Quat, vel: Vec3, charge: number): OwnState {
    return { tick, pos, rot, vel, steer: 0, spin: 0, susp: [0, 0, 0, 0], flags: CarFlag.Grounded, charge }
  }

  toState(): CarState {
    const s = this.state
    return {
      id: this.id,
      pos: s.pos,
      rot: s.rot,
      vel: s.vel,
      steer: s.steer,
      spin: s.spin,
      susp: s.susp,
      flags: (s.flags & OWN_FLAGS) | this.raceFlags(),
      charge: s.charge,
      lap: this.lap,
      cp: this.cp,
      rank: this.rank,
      score: this.score
    }
  }
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t }
}
