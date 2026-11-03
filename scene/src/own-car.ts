/**
 * Our own car, simulated here (protocol v4, docs/contracts/protocol.md).
 *
 * The server used to simulate every car and the scene drew ours 25 ms in the past, which
 * on a 200 ms round trip felt late and elastic: every key press took a round trip to show.
 * Now the scene runs its own car on the same code the server runs (the shared controller
 * over a shared cannon world holding the circuit and nothing else, since cars do not
 * collide), draws it at once and reports it. The server keeps the race: clock, phases,
 * checkpoints, respawns, records. It checks what we report against its envelopes and,
 * when it moves the car (the grid, a respawn, an infraction), says so with a `fix` that is
 * applied without argument.
 *
 * Everything here is free of the SDK, so it runs in Node as well as in the scene: the fixed
 * 60 Hz loop and its tick clock, the inputs and samples that go to the server, and how a
 * `fix` is applied. Drawing it is `index.ts` and `car.ts`.
 *
 * The clock. The local tick starts at the welcome's server tick plus half a round trip, so
 * it lands on the tick the server is running when the welcome arrives, and moves on by one
 * per fixed step. The round trip has to be a measured one: the welcome usually lands before
 * the first pong, and starting on a guess left the clock several ticks behind for most of a
 * lap, so the start waits for the pong and adds the time that has gone by since.
 *
 * Time is wall-clock time (`FrameClock`), not the explorer's `dt`: after a stall the
 * explorer hands over a clipped `dt`, and a loop fed on it ran in slow motion, hundreds of
 * ticks behind the server, with a car that never reached its speed. Small drift against
 * the server clock that `Connection` estimates is taken out by stretching or shrinking the
 * step by up to 1 %. Anything bigger is skipped, forward only: the steps a frame owes past
 * `MAX_STEPS_PER_FRAME` move the tick without being simulated (the car stays where it was,
 * which is what it did during the stall) and nothing is reported for them; and a tick the
 * ping clock shows more than `MAX_TICKS_BEHIND` behind jumps the same way. Never back: a
 * car ahead only slows down by the 1 %. The ping clock only says when: under load the round
 * trip is lopsided, half of it overshoots the server, and a client that never steps back
 * stayed ahead for good. So a jump lands on the snapshots' floor (`tickFloor`), which is
 * always behind the server, and the 1 % never speeds the tick past that floor either. A
 * skip costs the driver lap time, as laps are timed in our ticks, so it favours nobody; the
 * server accepts samples in a window round its tick.
 * A `fix` moves the tick on too, to just past the state it carries.
 */

import { CarController } from '../../shared/car-controller'
import { INPUT_MS, INPUT_REDUNDANCY, SNAPSHOT_RATE, TICK_DT, TICK_MS, TICK_RATE } from '../../shared/constants'
import { clamp, lerp, quatSlerp, yawDegrees, type Quat, type Vec3 } from '../../shared/math'
import { createWorld } from '../../shared/physics'
import type { PhysicsWorld } from '../../shared/physics/types'
import {
  CarFlag,
  encodeOwnState,
  type CarState,
  type ClientMessage,
  type FixReason,
  type RacePhase,
  type ServerMessage,
  type WireInput,
  type WireOwnState
} from '../../shared/protocol'
import type { Track } from '../../shared/tracks'
import { lerpAngle } from './net/snapshot-buffer'

/**
 * Draws the server's copy of our car as a translucent box next to the one we simulate, to
 * see by eye how far the two drift apart (try `LAG_MS=200 JITTER_MS=40 npm run server`).
 * Diagnostic only: off unless that is what is being looked at.
 */
export const SHOW_SERVER_GHOST = false

/**
 * For a server that still simulates our car itself and sends no `fix` (dev before the
 * server half of v4): stand in for the fixes it would have sent, from its copy of our car
 * in the snapshots (see `FixEmulator`). Without it such a server never releases the car and
 * nothing can be compared. Off for a v4 server, which sends its own.
 */
export const EMULATE_FIX = false

/**
 * Steps a single frame simulates at most; whatever it owes beyond is skipped, so a stall
 * cannot snowball. Six at the 2.4 ms a step measured in the explorer is 15 ms, and covers a
 * 100 ms hiccup at 30 fps without skipping anything.
 */
export const MAX_STEPS_PER_FRAME = 6
/** How far behind the server the tick may fall before it jumps forward to it. */
const MAX_TICKS_BEHIND = 30
/** Largest stretch or squeeze of the step, as a fraction: the server allows 1 % fast. */
const MAX_DRIFT_CORRECTION = 0.01
/**
 * Ticks of error the clock lets ride. The server clock estimate moves by about this much
 * with every pong on a jittery link, and chasing that would keep the step rate wobbling.
 */
const DRIFT_DEADBAND_TICKS = 1
/** Step rate correction per tick of error past the deadband: 3 ticks off is the full 1 %. */
const DRIFT_GAIN = 0.005
/** Fixed steps per `st`: the state goes out at the snapshot rate, 30 Hz. */
const STEPS_PER_STATE = TICK_RATE / SNAPSHOT_RATE

export type Fix = Extract<ServerMessage, { t: 'fix' }>

/** What the scene tells the car every frame. */
export type OwnCarFrame = {
  /** Wall-clock seconds since the last frame, from `FrameClock`. */
  dt: number
  /** Keys read this frame. The explorer reads them once a frame, so every step of it uses them. */
  bits: number
  /** Whether we have a car on the grid at all: joined, in the snapshot, not spectating. */
  active: boolean
  phase: RacePhase
  /** The tick the countdown ends on, from the newest countdown snapshot; null outside it. */
  goTick: number | null
  /** The room's circuit, which is what the car drives on whatever the menu is showing. */
  track: Track
  /** The server's tick right now, as the ping clock estimates it; null until it has a pong. */
  serverTick: number | null
  /**
   * A tick the server has certainly reached, from the snapshots (`SnapshotBuffer.tickFloor`);
   * null before the first. Below the server by a snapshot's delivery time.
   */
  tickFloor: number | null
  /** The measured round trip in ms; null until the first pong. */
  rttMs: number | null
  /** The race flags of our entry in the newest snapshot: `Respawning`, `Finished`. */
  serverFlags: number
}

/** The car as one fixed step left it: what is drawn and what is reported. */
export type OwnPose = {
  pos: Vec3
  rot: Quat
  vel: Vec3
  steer: number
  spin: number
  susp: [number, number, number, number]
  flags: number
  charge: number
}

/** Per-window figures for the preview's diagnostic line. */
export type OwnCarStats = {
  msPerStep: number
  worstMs: number
  /** Ticks skipped since the welcome: past `MAX_STEPS_PER_FRAME`, or jumping to the server. */
  skipped: number
  /** Step rate correction being applied, as a fraction (+0.01 is 1 % fast). */
  drift: number
  /** Server tick estimate minus our own, in ticks. */
  tickError: number
  fixes: Record<FixReason, number>
}

export class OwnCar {
  private world: PhysicsWorld | null = null
  private track: Track | null = null
  private controller: CarController | null = null
  /** Set by a welcome. Nothing runs before the first one, not even the clock. */
  private joined = false
  /** The welcome's server tick, and the time since it arrived, until the clock starts. */
  private welcomeTick = 0
  private sinceWelcomeMs = 0
  private clockStarted = false
  /** The tick the next step runs at. */
  private tick = 0
  /** Steps owed, fractional: what is left of it is how far the render is into the next step. */
  private owed = 0
  private active = false
  /**
   * True from a welcome, or from coming back onto the grid, until a `fix` has placed the car:
   * until then the server's copy is all there is to draw, and nothing is simulated or sent.
   */
  private awaitingFix = true
  /** The newest fix not applied yet; it is applied at the start of the next step. */
  private pendingFix: Fix | null = null
  /**
   * Set by a respawn fix, which ends the hold at once: a snapshot that left the server
   * before it may still carry `Respawning`, so the flag is ignored until one shows it clear.
   */
  private ignoreRespawning = false
  /** Whether the last step held the car for a respawn, for the flags it is drawn with. */
  private respawning = false
  /**
   * The GO tick of this race, kept from the countdown snapshots: the keys wait for it even
   * once a snapshot says `racing`. A clock that fell behind during the countdown (a stall)
   * would otherwise report the car moving on ticks before the server's GO, which the server
   * counts as a jumped start; waiting costs nothing on the lap, which is timed in our ticks.
   * Null outside a race, and when we arrived too late to see the countdown.
   */
  private goTick: number | null = null
  private previous: OwnPose | null = null
  private current: OwnPose | null = null

  private stepsSinceState = 0
  private lastState: WireOwnState | null = null
  /** Inputs stepped since the last `in`, and the last few sends, which are repeated. */
  private unsent: WireInput[] = []
  private sent: WireInput[][] = []
  private sinceInput = 0

  private stepMs = 0
  private steps = 0
  private worstMs = 0
  private skipped = 0
  private drift = 0
  private tickError = 0
  private fixes: Record<FixReason, number> = { grid: 0, respawn: 0, envelope: 0 }

  constructor(private readonly send: (message: ClientMessage) => void) {}

  /** A (re)join: the clock starts again from the server's tick, once the round trip is known. */
  onWelcome(serverTick: number): void {
    this.joined = true
    this.welcomeTick = serverTick
    this.sinceWelcomeMs = 0
    this.clockStarted = false
    this.owed = 0
    this.awaitingFix = true
    this.pendingFix = null
    this.ignoreRespawning = false
    this.goTick = null
    this.previous = null
    this.current = null
    this.skipped = 0
    this.fixes = { grid: 0, respawn: 0, envelope: 0 }
    this.dropUnsent()
  }

  /**
   * The server moved the car. Whatever we had not sent describes a car that is no longer
   * there, so it goes; the fix itself waits for the next step, inside the fixed loop.
   */
  onFix(fix: Fix): void {
    this.pendingFix = fix
    if (fix.reason in this.fixes) this.fixes[fix.reason]++
    this.dropUnsent()
  }

  /** Whether the local simulation is what should be drawn for our car this frame. */
  get live(): boolean {
    return this.active && !this.awaitingFix && this.current !== null
  }

  update(frame: OwnCarFrame): void {
    if (!this.joined) return
    if (!this.clockStarted) {
      this.sinceWelcomeMs += frame.dt * 1000
      if (frame.rttMs === null) return
      // The server had run `welcomeTick` when it sent the welcome, and this much time has
      // gone by since: the next tick to run is one past what it has run by now, and the
      // part of a tick already gone by is owed.
      const since = (frame.rttMs / 2 + this.sinceWelcomeMs) / TICK_MS
      this.tick = this.welcomeTick + 1 + Math.floor(since)
      this.owed = since - Math.floor(since)
      this.clockStarted = true
      return
    }
    // Coming back onto the grid, from the stands or the editor: wait for the server to say
    // where. A fix already on its way is kept, so one that beat the snapshot still counts.
    if (frame.active && !this.active) this.awaitingFix = true
    this.active = frame.active
    if (frame.active) this.ensureWorld(frame.track)
    if (frame.phase === 'countdown' && frame.goTick !== null) this.goTick = frame.goTick
    else if (frame.phase === 'lobby') this.goTick = null

    const due = frame.dt / TICK_DT
    this.owed += due * this.clockRate(frame.serverTick, frame.tickFloor, due)
    if (Math.floor(this.owed) > MAX_STEPS_PER_FRAME) {
      // The oldest of what is owed is skipped and the newest simulated, so the car comes out
      // of a stall where it went in and drives on from the present tick.
      const excess = Math.floor(this.owed) - MAX_STEPS_PER_FRAME
      this.skip(excess)
      this.owed -= excess
    }
    // Still far behind the server once this frame's time is counted (a clock estimate that
    // moved, time the explorer never reported): catch up at once rather than over minutes.
    // Measured where the frame will leave the render, which `tick - 1 + owed` already is.
    // The ping clock says when; the snapshots say how far, as it may run ahead of the server.
    if (frame.serverTick !== null && frame.tickFloor !== null) {
      const at = this.tick - 1 + this.owed
      if (frame.serverTick - at > MAX_TICKS_BEHIND && frame.tickFloor > at) {
        this.skip(Math.floor(frame.tickFloor - at))
      }
    }
    const steps = Math.floor(this.owed)
    this.owed -= steps
    for (let i = 0; i < steps; i++) this.step(frame)
    this.flushInputs(frame.dt)
  }

  /**
   * Moves the tick on `ticks` without simulating them. What was not sent belongs to ticks
   * before the gap; the next sample carries the new tick and the car where it was.
   */
  private skip(ticks: number): void {
    this.tick += ticks
    this.skipped += ticks
    this.dropUnsent()
  }

  /**
   * The step rate, from how far our tick is from the server's. The error is measured from
   * where this frame leaves the render, `tick - 1 + owed` plus the `due` ticks it brings:
   * the last step run is `tick - 1`, `owed` is how far time had moved on from it, and the
   * server estimate already counts this frame's time. Leaving `due` out made every frame
   * look a frame behind, and the clock ran a steady 0.7 % fast chasing it.
   */
  private clockRate(serverTick: number | null, tickFloor: number | null, due: number): number {
    if (serverTick === null) {
      this.drift = 0
      return 1
    }
    const at = this.tick - 1 + this.owed + due
    const error = serverTick - at
    const beyond = Math.sign(error) * Math.max(0, Math.abs(error) - DRIFT_DEADBAND_TICKS)
    this.tickError = error
    // Faster only while below the snapshots' floor: a ping clock that overshoots the server
    // would otherwise pull the tick past it, 1 % at a time. No snapshot yet, no floor, no hurry.
    const ceiling = tickFloor !== null && at < tickFloor ? MAX_DRIFT_CORRECTION : 0
    this.drift = clamp(beyond * DRIFT_GAIN, -MAX_DRIFT_CORRECTION, ceiling)
    return 1 + this.drift
  }

  /**
   * One world per circuit, built when the room is on one we have not got. The car keeps its
   * pose across the switch: a grid fix for the new circuit may already have been applied in
   * the old world, and is still where the car should be.
   */
  private ensureWorld(track: Track): void {
    if (this.track !== null && this.track.id === track.id) return
    const old = this.controller?.vehicle
    const carried = old ? { pos: old.position(), rot: old.rotation(), vel: old.linvel() } : null
    this.world?.dispose()
    this.world = createWorld(track)
    const spawn = track.spawns[0]
    const vehicle = carried
      ? this.world.createVehicle(carried.pos, yawDegrees(carried.rot))
      : this.world.createVehicle(spawn.pos, spawn.yaw)
    if (carried) {
      vehicle.setRotation(carried.rot)
      vehicle.setLinvel(carried.vel)
    }
    if (this.controller) this.controller.setTrack(track, vehicle)
    else this.controller = new CarController(track, vehicle)
    this.track = track
  }

  /**
   * One fixed tick, in the server's order: input, controller (`step` or `hold`), world.
   * The clock moves whether or not there is a car to move, because it is the server's clock
   * we are keeping.
   */
  private step(frame: OwnCarFrame): void {
    const c = this.controller
    const world = this.world
    if (!frame.active || c === null || world === null) {
      this.tick++
      return
    }
    const fix = this.pendingFix
    this.pendingFix = null
    if (fix === null && this.awaitingFix) {
      this.tick++
      return
    }

    // `Respawning` holds the car with the keys off until the server puts it back, as the
    // server does with its own copy; a respawn fix ends the hold there and then.
    if (fix?.reason === 'respawn') this.ignoreRespawning = true
    const respawning = (frame.serverFlags & CarFlag.Respawning) !== 0
    if (!respawning) this.ignoreRespawning = false
    const held = respawning && !this.ignoreRespawning
    this.respawning = held

    // The server's race, physically: in the lobby and through the countdown the car is
    // simulated with the keys off until our own GO tick, whatever phase the snapshots have
    // reached by then (zero bits, not only `racing` false, as the server's battery regen
    // reads the brake and throttle bits regardless); after the race the keys are read but do
    // not drive, as on the server. Only a race whose countdown we never saw starts on `racing`.
    const started = this.goTick !== null && this.tick >= this.goTick
    const racing = frame.phase === 'racing' ? this.goTick === null || started : frame.phase === 'countdown' && started
    const bits = held ? 0 : racing || frame.phase === 'finished' ? frame.bits : 0

    const start = Date.now()
    let placed = false
    if (fix !== null) {
      this.awaitingFix = false
      // The next sample must be newer than the state the server just gave us.
      if (this.tick <= fix.tick) this.tick = fix.tick + 1
      placed = true
    }
    c.setInput(bits)
    if (fix !== null && fix.reason !== 'grid') {
      // A respawn or a step back to the last accepted state: the controller's own respawn,
      // which also drops a trick, the thrusters and the ceiling run, then the fix's state.
      c.hold(TICK_DT, { pos: fix.pos, yaw: yawDegrees(fix.rot) })
      this.place(c, fix)
    } else {
      // The grid starts a race: the controller's reset clears what a new race starts
      // without (the ceiling run already scored, the pads' cooldowns), as on the server.
      if (fix !== null) {
        c.reset(fix.pos, yawDegrees(fix.rot))
        this.place(c, fix)
      }
      if (held) c.hold(TICK_DT)
      else c.step(TICK_DT, this.tick * TICK_MS, racing)
    }
    world.step()
    const ms = Date.now() - start
    this.stepMs += ms
    this.steps++
    if (ms > this.worstMs) this.worstMs = ms

    this.unsent.push([this.tick, bits])
    this.record(c, placed)
    this.tick++
  }

  /** The rest of a fix once the car is on its spot: exact orientation, velocity, battery. */
  private place(c: CarController, fix: Fix): void {
    c.vehicle.setRotation(fix.rot)
    c.vehicle.setLinvel(fix.vel)
    c.charge = fix.charge
  }

  /** Keeps the step for drawing and reports it every `STEPS_PER_STATE` steps. */
  private record(c: CarController, placed: boolean): void {
    const v = c.vehicle
    const pose: OwnPose = {
      pos: v.position(),
      rot: v.rotation(),
      vel: v.linvel(),
      steer: c.steer,
      spin: c.spin,
      susp: c.suspension(),
      flags: c.flags(),
      charge: c.charge
    }
    // A fix is a teleport: drawn from where it lands, not slid there across the circuit.
    this.previous = placed || this.current === null ? pose : this.current
    this.current = pose

    // The step a fix lands on is reported straight away, so the server hears from the car
    // where it put it rather than half a report later.
    if (placed) this.stepsSinceState = STEPS_PER_STATE - 1
    if (++this.stepsSinceState < STEPS_PER_STATE) return
    this.stepsSinceState = 0
    const state = encodeOwnState({ tick: this.tick, ...pose })
    this.send({ t: 'st', s: this.lastState ? [this.lastState, state] : [state] })
    this.lastState = state
  }

  /**
   * `in` at the same cadence and with the same redundancy as before v4: one sample per
   * step, stamped with the local tick it was applied on, and the last few sends repeated.
   * Nothing is led any more: the server no longer waits for these to simulate us.
   */
  private flushInputs(dt: number): void {
    this.sinceInput += dt * 1000
    if (this.sinceInput < INPUT_MS || this.unsent.length === 0) return
    this.sinceInput = 0
    this.sent.push(this.unsent)
    this.unsent = []
    if (this.sent.length > INPUT_REDUNDANCY) this.sent.shift()
    const payload: WireInput[] = []
    for (const batch of this.sent) for (const input of batch) payload.push(input)
    this.send({ t: 'in', i: payload })
  }

  private dropUnsent(): void {
    this.unsent = []
    this.sent = []
    this.lastState = null
  }

  /**
   * The car at the render instant: between the last two steps, by how far into the next
   * one the frame is. Null when the scene should draw the server's copy instead.
   */
  sample(): OwnPose | null {
    if (!this.live) return null
    const a = this.previous ?? this.current!
    const b = this.current!
    const t = clamp(this.owed, 0, 1)
    return {
      pos: lerpVec(a.pos, b.pos, t),
      rot: quatSlerp(a.rot, b.rot, t),
      vel: lerpVec(a.vel, b.vel, t),
      steer: lerp(a.steer, b.steer, t),
      spin: lerpAngle(a.spin, b.spin, t),
      susp: [
        lerp(a.susp[0], b.susp[0], t),
        lerp(a.susp[1], b.susp[1], t),
        lerp(a.susp[2], b.susp[2], t),
        lerp(a.susp[3], b.susp[3], t)
      ],
      flags: b.flags | (this.respawning ? CarFlag.Respawning : 0),
      charge: lerp(a.charge, b.charge, t)
    }
  }

  /** The figures since the last call, for the diagnostic line; the step timing starts over. */
  takeStats(): OwnCarStats {
    const stats: OwnCarStats = {
      msPerStep: this.stepMs / Math.max(this.steps, 1),
      worstMs: this.worstMs,
      skipped: this.skipped,
      drift: this.drift,
      tickError: this.tickError,
      fixes: { ...this.fixes }
    }
    this.stepMs = 0
    this.steps = 0
    this.worstMs = 0
    return stats
  }
}

function lerpVec(a: Vec3, b: Vec3, t: number): Vec3 {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), z: lerp(a.z, b.z, t) }
}

/** A move this long between two snapshots is the server putting the car somewhere. */
const TELEPORT_METRES = 10

/**
 * The fixes a server that simulates our car itself would have sent, read off its copy of
 * the car in the snapshots: see `EMULATE_FIX`. The car is placed where that copy is when
 * it first appears, when the room goes back to the lobby or into the countdown (both put
 * the grid back), when a respawn ends, and when the copy jumps somewhere else. Only for
 * comparing against such a server: a v4 server sends the real thing.
 */
export class FixEmulator {
  private lastTick = -1
  private last: CarState | null = null
  private lastPhase: RacePhase | null = null

  reset(): void {
    this.lastTick = -1
    this.last = null
    this.lastPhase = null
  }

  /** Looks at the newest snapshot, once each; returns the fix it implies, if any. */
  observe(snapshotTick: number, phase: RacePhase, own: CarState | undefined): Fix | null {
    if (snapshotTick === this.lastTick) return null
    this.lastTick = snapshotTick
    const before = this.last
    const phaseBefore = this.lastPhase
    this.last = own ?? null
    this.lastPhase = phase
    if (!own) return null
    let reason: FixReason | null = null
    if (before === null) reason = 'grid'
    else if (phase !== phaseBefore && (phase === 'lobby' || phase === 'countdown')) reason = 'grid'
    else if ((before.flags & CarFlag.Respawning) !== 0 && (own.flags & CarFlag.Respawning) === 0) reason = 'respawn'
    else if (Math.hypot(own.pos.x - before.pos.x, own.pos.y - before.pos.y, own.pos.z - before.pos.z) > TELEPORT_METRES)
      reason = 'grid'
    if (reason === null) return null
    return { t: 'fix', tick: snapshotTick, pos: own.pos, rot: own.rot, vel: own.vel, charge: own.charge, reason }
  }
}

/**
 * Frame time from the wall clock. The explorer's `dt` is clipped after a stall (and maybe
 * per frame), so time measured by summing it falls behind real time, and with it our car's
 * tick clock, the ping clock and the render instant of every other car. The explorer's own
 * `dt` is still summed alongside, for the diagnostic ratio that shows whether it clips.
 */
export class FrameClock {
  private last: number | null = null
  private wallSum = 0
  private engineSum = 0

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Seconds since the last frame by the wall clock, given the explorer's `dt` for it. */
  frame(engineDt: number): number {
    const now = this.now()
    // The first frame has nothing to measure against, and a clock set backwards is not time.
    const dt = this.last === null || now < this.last ? engineDt : (now - this.last) / 1000
    this.last = now
    this.wallSum += dt
    this.engineSum += engineDt
    return dt
  }

  /** Wall-clock time over the explorer's `dt` since the last call: 1 when it does not clip. */
  takeRatio(): number {
    const ratio = this.engineSum > 0 ? this.wallSum / this.engineSum : 1
    this.wallSum = 0
    this.engineSum = 0
    return ratio
  }
}
