/**
 * Scene entry point.
 *
 * The client simulates its own car (protocol v4, `own-car.ts`): read the keys, step the
 * car on the shared physics at 60 Hz, draw it at once and report it to the server, which
 * keeps the race and corrects the car with a `fix` when it has to. Every other car, bots
 * included, is the server's, drawn INTERPOLATION_DELAY_MS in the past so it can always be
 * interpolated rather than guessed. Cars do not collide, so the two never have to agree.
 *
 * One system per frame:
 *  1. advance the local clock and the connection (ping, reconnect), then our car
 *  2. sample every other car from the snapshot buffer at the render instant, put ours in
 *     from the local simulation, and draw them all
 *  3. keep the chase camera on our own car and refresh the HUD
 */

import { engine } from '@dcl/sdk/ecs'
import { getRealm } from '~system/Runtime'
import { SNAPSHOT_RATE, TICK_MS, TICK_RATE } from '../../shared/constants'
import { vlen, yawDegrees } from '../../shared/math'
import { CarFlag, InputBit, type GameEvent, type PlayerInfo, type Standing } from '../../shared/protocol'
import { isTrackId, trackById } from '../../shared/tracks'
import { activeCheckpoints, activeTrack, setActiveTrack } from './active-track'
import { cheer, forgetMissing, updateCarAudio } from './audio'
import { carRoot, dropMissing, parkCar, renderCar, renderGhost, setDriverNames } from './car'
import { updateSkidmarks } from './skidmarks'
import { detach, follow } from './camera'
import { updateFlyover } from './cinematic'
import { playerIdentity, serverUrl } from './config'
import { dropBoost, readInputBits, respawnPressed } from './input'
import { Connection } from './net/connection'
import type { SampledCar } from './net/snapshot-buffer'
import { EMULATE_FIX, FixEmulator, FrameClock, OwnCar, SHOW_SERVER_GHOST } from './own-car'
import { detectPlatform } from './platform'
import { setDecorFocus } from './decor'
import { buildTrack, clearTrack } from './track-render'
import { hud, menu, setupUi } from './ui'
import { clearEditorWorld, drawEditorWorld, editor } from './editor/world'

/**
 * What the speedometer multiplies the real speed by.
 *
 * Display only: the simulation is unchanged, and every distance on this circuit is laid
 * out against the real figure. The car tops out at 30 m/s, which is a true 108 km/h, and
 * at the scale of a Decentraland parcel that reads as slower than it feels. 1.5 puts the
 * needle where the driving says it should be: about 160 flat out, 215 on boost.
 */
const SPEEDO_EXAGGERATION = 1.5

/**
 * Monotonic scene clock in ms, accumulated from wall-clock frame times: the ping clock,
 * our car's ticks and the render instant of every other car all hang off it.
 */
let localNow = 0
const frameClock = new FrameClock()
let players: PlayerInfo[] = []
/** This frame's own input bits, kept for the sounds that have no flag on the wire. */
let inputBits = 0
/** Whether this is a preview, which is where the simulation's diagnostic line shows. */
let preview = false
/** Seconds since the diagnostic line was last written. */
let sinceDiag = 0
const fixEmulator = new FixEmulator()
const connection = new Connection({
  onEvents: handleEvents,
  onWelcome: (tick) => {
    ownCar.onWelcome(tick)
    fixEmulator.reset()
  },
  onFix: (fix) => ownCar.onFix(fix),
  onPlayers: (list) => {
    players = list
    const me = list.find((p) => p.id === connection.playerId)
    if (editor.open && me && !me.spectator) connection.spectate(true)
    hud.spectator = me?.spectator === true
    // The lobby card's roster: everyone who would drive, bots included, and who is ready.
    const drivers = list.filter((p) => !p.spectator)
    hud.pilots = drivers.length
    hud.ready = drivers.filter((p) => p.ready).length
    hud.racers = drivers.map(({ id, name, ready, bot }) => ({ id, name, ready, bot }))
    setDriverNames(list, connection.playerId)
  },
  onStandings: (list) => {
    hud.standings = list
  }
})
const ownCar = new OwnCar((message) => connection.send(message))

function toast(message: string, ms = 2200): void {
  hud.toast = message
  hud.toastMs = ms
}

function handleEvents(events: GameEvent[]): void {
  for (const event of events) {
    const mine = 'id' in event && event.id === connection.playerId
    switch (event.t) {
      case 'countdown':
        hud.bigMessage = 'GET READY'
        break
      case 'go':
        hud.bigMessage = 'GO!'
        setTimeout(() => {
          if (hud.bigMessage === 'GO!') hud.bigMessage = ''
        }, 900)
        break
      case 'trick':
        if (mine) {
          toast(`${event.name}  +${event.points}`)
          cheer()
        }
        break
      case 'lap':
        if (mine) toast(`LAP ${event.lap}  ${event.best ? 'BEST ' : ''}${(event.lapMs / 1000).toFixed(2)}s`)
        break
      case 'pad':
        if (mine) toast('CHARGE PAD')
        break
      case 'respawn':
        if (mine) toast('RESPAWN')
        break
      case 'invert':
        if (mine && event.entered) toast('ROADSTER FLIP')
        break
      case 'finish':
        if (mine) hud.bigMessage = `FINISHED  P${event.rank}`
        break
      case 'race-end':
        hud.standings = event.standings
        hud.bigMessage = podiumText(event.standings)
        break
      case 'track':
        // The vote has been counted. Said out loud when a draw decided it, because
        // otherwise a circuit nobody seems to have picked just appears.
        if (isTrackId(event.track)) {
          const name = trackById(event.track).name
          if (event.tie) toast(`${name}, BY DRAW`, 3500)
        }
        break
    }
  }
}

function podiumText(standings: Standing[]): string {
  const winner = standings.find((s) => s.rank === 1)
  return winner ? `WINNER: ${winner.name}` : 'RACE OVER'
}

function netSystem(engineDt: number): void {
  // Wall-clock time from here on: the explorer clips its `dt` after a stall, and summing
  // that put the whole client behind real time (see `FrameClock`).
  const dt = frameClock.frame(engineDt)
  localNow += dt * 1000
  connection.update(dt, localNow)
  inputBits = editor.open ? 0 : readInputBits(dt)
  if (!editor.open && respawnPressed()) connection.requestRespawn()

  // Our car, on the newest snapshot rather than the delayed render: the phase, the room's
  // circuit and our race flags are wanted as soon as they are known.
  const snapshot = connection.buffer.latest()
  const own = snapshot?.cars.get(connection.playerId)
  if (EMULATE_FIX && snapshot) {
    const fix = fixEmulator.observe(snapshot.tick, snapshot.race.phase, own)
    if (fix) ownCar.onFix(fix)
  }
  const race = snapshot?.race
  ownCar.update({
    dt,
    bits: inputBits,
    active: connection.playerId >= 0 && own !== undefined && !editor.open,
    phase: race?.phase ?? 'lobby',
    // The GO lands on a server tick the countdown already tells us, and our tick runs on
    // the server's clock: starting on it rather than on the `go` event, half a round trip
    // later, starts us with everyone else.
    goTick: snapshot && race?.phase === 'countdown' ? snapshot.tick + Math.ceil(race.phaseMs / TICK_MS) : null,
    track: race && isTrackId(race.track) ? trackById(race.track) : activeTrack(),
    serverTick: connection.clockSynced ? connection.serverNow(localNow) / TICK_MS : null,
    tickFloor: connection.buffer.tickFloor(Date.now()),
    rttMs: connection.clockSynced ? connection.roundTripMs : null,
    serverFlags: own?.flags ?? 0
  })
}

/**
 * Our car as drawn this frame: the local simulation's physical half, and the race half of
 * our entry in the newest snapshot (lap, checkpoint, rank, score, `Finished`). Null while
 * there is no local car to draw, and then the server's copy stands in.
 */
function ownSample(): SampledCar | null {
  const pose = ownCar.sample()
  if (pose === null) return null
  const entry = connection.buffer.latest()?.cars.get(connection.playerId)
  return {
    ...pose,
    id: connection.playerId,
    flags: pose.flags | ((entry?.flags ?? 0) & CarFlag.Finished),
    lap: entry?.lap ?? 0,
    cp: entry?.cp ?? -1,
    rank: entry?.rank ?? 1,
    score: entry?.score ?? 0,
    extrapolated: false
  }
}

function renderSystem(dt: number): void {
  if (editor.open) return
  const cars = connection.buffer.sample(localNow)
  const local = ownSample()
  if (local) cars.set(local.id, local)
  renderGhost(SHOW_SERVER_GHOST && local ? (connection.buffer.latest()?.cars.get(local.id) ?? null) : null)
  const braking = (inputBits & (InputBit.Brake | InputBit.Handbrake)) !== 0
  hud.boostRequested = (inputBits & InputBit.Boost) !== 0
  for (const [, car] of cars) {
    renderCar(car)
    updateSkidmarks(car)
    const root = carRoot(car.id)
    if (root !== null) updateCarAudio(car, root, braking && car.id === connection.playerId)
  }
  dropMissing(cars)
  forgetMissing(cars)

  hud.blips = []
  for (const [, car] of cars) {
    if ((car.flags & CarFlag.Respawning) !== 0) continue
    hud.blips.push({ id: car.id, x: car.pos.x, z: car.pos.z, mine: car.id === connection.playerId })
  }

  const mine = cars.get(connection.playerId)
  // In the lobby, behind the open menu, the camera flies the circuit; with the menu folded
  // it is the avatar's. From START on, the chase takes over from the flyover with a 1 s blend.
  const inLobby = hud.phase === 'lobby'
  const flyover = updateFlyover(
    inLobby && hud.connected && !hud.spectator,
    !hud.menuMinimised,
    activeTrack(),
    dt
  )
  // The flyover moves the camera, so the scenery follows it rather than the parked car.
  setDecorFocus(mine ? { x: mine.pos.x, z: mine.pos.z } : null, flyover)
  if (mine) {
    if (!flyover) {
      if (inLobby) detach()
      else follow(mine, dt)
    }
    hud.speedKmh = vlen(mine.vel) * 3.6 * SPEEDO_EXAGGERATION
    hud.charge = mine.charge
    hud.headingDeg = yawDegrees(mine.rot)
    // Empty battery: the car has already stopped boosting, so stop asking for it too.
    if (mine.charge <= 0) dropBoost()
    hud.flags = mine.flags
    hud.lap = mine.lap
    hud.rank = mine.rank
    hud.score = mine.score
    hud.checkpoint = mine.cp + 1
    // Checkpoints are mandatory and in order, so "next" is simply the one after the last
    // one taken, wrapping back to the start line at the end of a lap.
    const checkpoints = activeCheckpoints()
    const next = (mine.cp + 1) % checkpoints.length
    hud.nextCheckpoint = {
      x: checkpoints[next].pos.x,
      z: checkpoints[next].pos.z,
      label: `${next + 1}/${checkpoints.length}`
    }
  } else {
    if (!flyover) detach()
    hud.nextCheckpoint = null
  }
  hud.drivers = cars.size > 0 ? cars.size : players.length
}

function hudSystem(dt: number): void {
  const race = connection.buffer.latestRace()
  hud.connected = connection.status === 'connected' && connection.playerId >= 0
  hud.pingMs = connection.roundTripMs
  // Smoothed, because a per-frame reciprocal of dt is unreadable.
  hud.fps += (1 / Math.max(dt, 0.001) - hud.fps) * 0.1
  // The menu folds into its button over a third of a second, rather than cutting, so it
  // is obvious where it went and where to click to get it back.
  const target = hud.menuMinimised ? 0 : 1
  const step = dt / 0.32
  hud.menuAnim = target > hud.menuAnim
    ? Math.min(target, hud.menuAnim + step)
    : Math.max(target, hud.menuAnim - step)
  hud.snapshotGapMs = connection.buffer.lastGapMs
  hud.trackMismatch = connection.trackMismatch
  hud.extrapolationMs = connection.buffer.extrapolatingMs
  sinceDiag += dt
  if (preview && sinceDiag >= 1) {
    sinceDiag = 0
    const s = ownCar.takeStats()
    const sign = (v: number) => (v >= 0 ? '+' : '')
    hud.simDiag =
      `own sim ${s.msPerStep.toFixed(2)} ms/step (worst ${s.worstMs}) · skipped ${s.skipped} · ` +
      `wall/dt ${frameClock.takeRatio().toFixed(2)} · ` +
      `drift ${sign(s.drift)}${(s.drift * 100).toFixed(2)}% (${sign(s.tickError)}${s.tickError.toFixed(1)} ticks) · ` +
      `fix grid ${s.fixes.grid} respawn ${s.fixes.respawn} envelope ${s.fixes.envelope}`
  }
  hud.statusText =
    connection.status === 'offline'
      ? `offline — ${connection.lastError || 'reconnecting'}`
      : connection.playerId < 0
        ? 'joining race…'
        : 'connecting to race server…'

  if (race) {
    // The room switched circuit: take the old one down and draw the new one. Compared by
    // id rather than on the `track` event, so a player who joins after the switch, or
    // misses the event, still ends up on the circuit the room is racing on.
    const displayedTrack = race.phase === 'lobby' ? hud.myVote ?? race.track : race.track
    if (!editor.open && isTrackId(displayedTrack) && setActiveTrack(displayedTrack)) {
      clearTrack()
      buildTrack(activeTrack())
      hud.checkpoints = activeTrack().checkpointCount
    }
    hud.track = race.track
    hud.votes = race.votes ?? {}
    // A vote lives for one lobby, on the server and so here.
    if (race.phase !== 'lobby') hud.myVote = null
    hud.phase = race.phase
    hud.phaseMs = race.phaseMs
    hud.raceTimeMs = race.timeMs
    hud.laps = race.laps
    hud.mode = race.mode
    hud.bots = race.bots
    hud.joining = race.joining
    if (race.phase === 'countdown') {
      const seconds = Math.ceil(race.phaseMs / 1000)
      hud.bigMessage = seconds > 0 ? String(seconds) : 'GO!'
    } else if (race.phase === 'lobby') {
      // The menu is on screen in the lobby and says this itself; printing it again in the
      // middle of the screen just put two texts on top of each other.
      hud.bigMessage = ''
    } else if (race.phase === 'racing' && hud.bigMessage !== 'GO!' && !hud.bigMessage.startsWith('FINISHED')) {
      hud.bigMessage = ''
    }
  }

  if (hud.toastMs > 0) {
    hud.toastMs -= dt * 1000
    if (hud.toastMs <= 0) hud.toast = ''
  }
}

export function main(): void {
  // Asked once: it decides whether the on-screen driving controls exist at all.
  void detectPlatform()
  buildTrack(activeTrack())
  // A Roadster parked on the gravel beside the grid, where the avatar arrives (the
  // `paddock` spawn point in scene.json), nose towards the newcomer and a touch towards the
  // track. On the far side of the straight from the grandstands, which hid both. On the
  // gravel plane, which sits a centimetre up, so the wheels rest on it rather than in it.
  parkCar({ x: 255.5, y: 0.66, z: 72.5 }, 265)
  setupUi()
  // The diagnostic line is for whoever is running a preview, not for players.
  void getRealm({})
    .then(({ realmInfo }) => {
      preview = realmInfo?.isPreview === true
    })
    .catch(() => {})
  // The top bar only ever asks; the room decides, and the next snapshot tells us what it
  // decided. Nothing here mutates the local settings optimistically.
  menu.setMode = (mode) => connection.setMode(mode)
  menu.setBots = (count) => connection.setBots(count)
  menu.setLaps = (laps) => connection.setLaps(laps)
  // Highlighted straight away: the server sends no confirmation, only the count.
  menu.vote = (track) => {
    hud.myVote = track
    if (setActiveTrack(track)) {
      clearTrack()
      buildTrack(activeTrack())
      hud.checkpoints = activeTrack().checkpointCount
    }
    connection.vote(track)
  }
  menu.start = () => connection.startRace()
  menu.leaveRace = () => connection.leaveRace()
  menu.setSpectator = (on) => connection.spectate(on)

  let editorWasSpectator = false
  let editorWasReady = false
  editor.openEditor = () => {
    if (editor.open || hud.phase !== 'lobby') return
    editorWasSpectator = hud.spectator
    editorWasReady = players.find((p) => p.id === connection.playerId)?.ready ?? true
    connection.spectate(true)
    dropBoost()
    updateFlyover(false, false, activeTrack(), 0)
    detach()
    clearTrack()
    dropMissing(new Map())
    forgetMissing(new Map())
    editor.open = true
    drawEditorWorld()
  }
  editor.closeEditor = () => {
    clearEditorWorld()
    editor.open = false
    buildTrack(activeTrack())
    if (hud.phase === 'lobby') {
      connection.spectate(editorWasSpectator)
      connection.setReady(editorWasReady)
    }
  }

  // The realm has to be asked before the first socket is opened, so the connection starts
  // one turn of the event loop later than everything else. The HUD already says
  // "connecting to race server…" until the welcome lands, so there is nothing to hide.
  void Promise.all([serverUrl(), playerIdentity()]).then(([url, identity]) => {
    connection.identity = identity
    console.log(`[roadster] server ${url} as ${identity.name}${identity.address ? ` (${identity.address})` : ' (guest)'}`)
    // Strip the scheme: the host is the part worth a line of the HUD.
    hud.serverHost = url.replace(/^wss?:\/\//, '')
    connection.connect(url)
    // Ready by default, so a multiplayer lobby is not waiting on us.
    connection.setReady(true)
  })

  engine.addSystem(netSystem, 200)
  engine.addSystem(renderSystem, 100)
  engine.addSystem(hudSystem, 50)

  console.log(
    `[roadster] client up — own car simulated at ${TICK_RATE} Hz, the rest drawn from ${SNAPSHOT_RATE} Hz snapshots`
  )
}
