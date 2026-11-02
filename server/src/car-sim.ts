/**
 * One car in a race: the race rules, and the two kinds of car they run on.
 *
 * `RaceCar` holds what the server decides about any car, whoever simulates it: checkpoints
 * and laps, respawns and where they land, trick scoring, and the detectors for a car that is
 * out of the world, off the circuit, on its roof or wedged. Two cars sit on top of it:
 *
 * - `CarSim`, a bot: the shared car controller (`shared/car-controller.ts`) simulated here,
 *   one fixed tick at a time. The controller turns key bits into forces and owns the car's
 *   physical state and its battery; it is the same code the scene runs.
 * - `ReportedCar` (`reported-car.ts`), a human since protocol v4: the client simulates its own
 *   car and reports it, and the rules run on the samples the server accepted.
 *
 * The rules read the car through `CarView`, so a bot and a human are judged by the same
 * code. Times are in the car's own clock: the room's for a bot, the client's ticks for a
 * human (see `ReportedCar`).
 */

import { RACE, TRICK } from '../../shared/constants'
import { CarController, type CarHappening } from '../../shared/car-controller'
import { pointInBox } from '../../shared/geometry'
import { vdot, vlen, type Vec3 } from '../../shared/math'
import type { Vehicle } from '../../shared/physics/types'
import { CarFlag, hasBit, InputBit, type CarState, type GameEvent } from '../../shared/protocol'
import { checkpointsOf, respawnFor, spawnHeightAt, type Surface, type Track, type Trigger } from '../../shared/tracks'

const UP: Vec3 = { x: 0, y: 1, z: 0 }

/** Points for a scripted trick when it completes; the ones not listed score nothing. */
const TRICK_POINTS: Record<string, number> = { 'Barrel Roll': 300 }

/** What the recovery detectors read of a car, as the controller or a sample left it. */
export type CarView = {
  pos: Vec3
  up: Vec3
  linvel: Vec3
  /** Signed speed along the nose. */
  speed: number
  grounded: boolean
  inverted: boolean
  tricking: boolean
  throttle: boolean
  brake: boolean
}

export abstract class RaceCar {
  /** The circuit and what this car tests against, kept apart from the Track. */
  protected track!: Track
  protected checkpoints: Trigger[] = []
  private drivableSurfaces: Surface[] = []

  lap = 0
  /** Checkpoint index last passed, counting continuously across laps. */
  cpTotal = -1
  /** Checkpoint index within the current lap. */
  cp = -1
  rank = 1
  score = 0
  finished = false
  /** Room clock, ms: when the race was over for this car, as if it had crossed on the room's clock. */
  finishedAtMs = 0
  bestLapMs = 0
  /** When the current lap began, in this car's clock. */
  lapStartMs = 0
  /** When the race began, in this car's clock; `lapStartMs - raceStartMs` at the last line is the race time. */
  raceStartMs = 0
  protected restingMs = 0
  protected stuckMs = 0
  protected respawnMs = 0
  protected offCircuitCheckMs = 0
  protected offCircuitMs = 0
  private lastSurface = 0

  constructor(
    readonly id: number,
    public name: string,
    protected spawn: { pos: Vec3; yaw: number },
    track: Track
  ) {
    this.setRulesTrack(track)
  }

  /** Where the car is now, for the standings' tie break. */
  abstract position(): Vec3
  abstract toState(): CarState
  /** The race starts on this room tick, at `nowMs` on the room's clock. */
  abstract startRace(nowMs: number, tick: number): void

  protected setRulesTrack(track: Track): void {
    this.track = track
    this.checkpoints = checkpointsOf(track)
    this.drivableSurfaces = track.surfaces.filter((surface) =>
      surface.kind === 'road' || surface.kind === 'ramp' || surface.kind === 'ceiling' || surface.kind === 'startline'
    )
    this.offCircuitCheckMs = 0
    this.offCircuitMs = 0
    this.lastSurface = 0
  }

  /** Clears all per-race progress, with the grid slot this car starts from. */
  protected resetProgress(spawn: { pos: Vec3; yaw: number }, nowMs: number): void {
    // Kept, so a respawn before the first checkpoint goes back to this grid slot.
    this.spawn = spawn
    this.lap = 0
    this.cp = -1
    this.cpTotal = -1
    this.score = 0
    this.finished = false
    this.finishedAtMs = 0
    this.bestLapMs = 0
    this.lapStartMs = nowMs
    this.raceStartMs = nowMs
    this.restingMs = 0
    this.stuckMs = 0
    this.respawnMs = 0
    this.offCircuitCheckMs = 0
    this.offCircuitMs = 0
    this.lastSurface = 0
  }

  get respawning(): boolean {
    return this.respawnMs > 0
  }

  requestRespawn(): void {
    if (this.respawnMs <= 0) this.respawnMs = RACE.respawnDelayMs
  }

  /** Where a respawn puts this car: its grid slot before the first checkpoint, else the last one. */
  protected respawnSpot(): { pos: Vec3; yaw: number } {
    const point = this.cpTotal < 0 ? this.spawn : respawnFor(this.track, this.cp)
    // Lanes, not a single point. Two cars that go off at the same checkpoint otherwise
    // respawn inside each other, wedge, trip the stuck detector and respawn again —
    // seen in the harness as two cars sitting on the same metre for a whole race with
    // eighteen respawns each. The offset is derived from the id, so a car always lands
    // in the same lane and two different cars never land in the same one.
    const lane = ((this.id % 3) - 1) * 3.2
    const across = (point.yaw * Math.PI) / 180
    const spot = {
      x: point.pos.x + Math.cos(across) * lane,
      y: point.pos.y,
      z: point.pos.z - Math.sin(across) * lane
    }
    spot.y = spawnHeightAt(this.track, spot.x, spot.z, point.yaw)
    this.restingMs = 0
    this.stuckMs = 0
    this.offCircuitCheckMs = 0
    this.offCircuitMs = 0
    return { pos: spot, yaw: point.yaw }
  }

  /**
   * The detectors that put a car back on the circuit: out of the world, off the circuit for
   * too long, on its roof or resting in the air, wedged. `dt` is the time the view covers.
   */
  protected recover(c: CarView, dt: number, racing: boolean): void {
    const pos = c.pos
    const absSpeed = Math.abs(c.speed)
    if (pos.y < RACE.killY || pos.y > this.track.extent) {
      this.requestRespawn()
    }
    if (racing) {
      this.offCircuitCheckMs += dt * 1000
      if (this.offCircuitCheckMs >= RACE.offCircuitCheckMs) {
        const elapsed = this.offCircuitCheckMs
        this.offCircuitCheckMs = 0
        this.offCircuitMs = this.onCircuit(pos) ? 0 : this.offCircuitMs + elapsed
        if (this.offCircuitMs >= RACE.offCircuitResetMs) this.requestRespawn()
      }
    } else {
      this.offCircuitCheckMs = 0
      this.offCircuitMs = 0
    }
    const uprightDot = vdot(c.up, UP) * (c.inverted ? -1 : 1)
    const onRoof = c.grounded && uprightDot < Math.cos((TRICK.cleanLandingDegrees * Math.PI) / 180)
    const resting = !c.grounded && vlen(c.linvel) < 1.5 && !c.tricking
    if (resting || (onRoof && absSpeed < 1)) {
      this.restingMs += dt * 1000
      if (this.restingMs > TRICK.flippedResetMs) this.requestRespawn()
    } else {
      this.restingMs = 0
    }
    // Wedged: upright, on the ground, asking for power and going nowhere. This is what
    // happens when a car slides off the side of a ramp and jams against it, where none of
    // the checks above apply, and without it the car sits there for the rest of the race.
    if (c.grounded && absSpeed < 1.5 && (c.throttle || c.brake) && !c.tricking) {
      this.stuckMs += dt * 1000
      if (this.stuckMs > TRICK.stuckResetMs) this.requestRespawn()
    } else {
      this.stuckMs = 0
    }
  }

  /** Over a drivable surface, within `RACE.offCircuitMargin`: the off-circuit test. */
  protected onCircuit(pos: Vec3): boolean {
    const count = this.drivableSurfaces.length
    for (let offset = 0; offset < count; offset++) {
      const index = (this.lastSurface + offset) % count
      if (pointInBox(pos, this.drivableSurfaces[index], RACE.offCircuitMargin)) {
        this.lastSurface = index
        return true
      }
    }
    return false
  }

  /** The checkpoint this car has to pass next. */
  protected nextCheckpoint(): number {
    return (this.cp + 1) % this.checkpoints.length
  }

  /** Passes checkpoint `next` at `atMs`, in this car's clock, completing a lap on the line. */
  protected passCheckpoint(next: number, atMs: number, events: GameEvent[]): void {
    this.cp = next
    this.cpTotal++
    events.push({ t: 'cp', id: this.id, cp: next })
    if (next === 0 && this.cpTotal > 0) {
      const lapMs = atMs - this.lapStartMs
      this.lapStartMs = atMs
      this.lap++
      const best = this.bestLapMs === 0 || lapMs < this.bestLapMs
      if (best) this.bestLapMs = lapMs
      events.push({ t: 'lap', id: this.id, lap: this.lap, lapMs, best })
    }
  }

  /** Turns what the car did into points and the events the clients announce. */
  protected award(h: CarHappening, events: GameEvent[]): void {
    switch (h.t) {
      case 'invert':
        events.push({ t: 'invert', id: this.id, entered: h.entered })
        break
      case 'ceilingRun':
        this.score += 500
        events.push({ t: 'trick', id: this.id, name: 'Ceiling Run', points: 500 })
        break
      case 'pad':
        events.push({ t: 'pad', id: this.id })
        break
      case 'trick': {
        const points = TRICK_POINTS[h.name] ?? 0
        if (points > 0) {
          this.score += points
          events.push({ t: 'trick', id: this.id, name: h.name, points })
        }
        break
      }
      case 'landing': {
        const points = Math.round(h.airborneMs / 10) + h.cleared * 100 + (h.rolls + h.flips) * 300
        let name = h.airborneMs > 900 ? 'Huge Air' : 'Big Air'
        if (h.rolls > 0) name = h.rolls > 1 ? `${h.rolls}x Barrel Roll` : 'Barrel Roll'
        else if (h.flips > 0) name = h.pitch < 0 ? 'Backflip' : 'Frontflip'
        this.score += points
        events.push({ t: 'trick', id: this.id, name, points })
        break
      }
    }
  }

  /** How far around the lap this car is, used to sort the standings. */
  progress(): number {
    return this.lap * this.checkpoints.length + (this.cp + 1)
  }

  /** The race flags the server owns, on top of the physical ones. */
  protected raceFlags(): number {
    let flags = 0
    if (this.respawnMs > 0) flags |= CarFlag.Respawning
    if (this.finished) flags |= CarFlag.Finished
    return flags
  }
}

/** A bot: the shared controller, simulated here on the room's tick. */
export class CarSim extends RaceCar {
  readonly controller: CarController

  constructor(id: number, name: string, vehicle: Vehicle, spawn: { pos: Vec3; yaw: number }, track: Track) {
    super(id, name, spawn, track)
    this.controller = new CarController(track, vehicle)
  }

  get vehicle(): Vehicle {
    return this.controller.vehicle
  }

  /** The battery, which is the controller's; settable for tests that start full. */
  get charge(): number {
    return this.controller.charge
  }

  set charge(value: number) {
    this.controller.charge = value
  }

  position(): Vec3 {
    return this.controller.vehicle.position()
  }

  /**
   * Moves the car onto another circuit: a new circuit is a new physics world, so the
   * chassis comes with it. Progress is the caller's to reset with `resetForRace`.
   */
  setTrack(track: Track, vehicle: Vehicle): void {
    this.setRulesTrack(track)
    this.controller.setTrack(track, vehicle)
  }

  setInput(bits: number): void {
    this.controller.setInput(bits)
  }

  /** Puts the car back on the grid and clears all per-race progress. */
  resetForRace(spawn: { pos: Vec3; yaw: number }, nowMs: number): void {
    this.resetProgress(spawn, nowMs)
    this.controller.reset(spawn.pos, spawn.yaw)
  }

  startRace(nowMs: number): void {
    this.lapStartMs = nowMs
    this.raceStartMs = nowMs
  }

  /**
   * Advances this car one tick.
   * @param racing false during lobby/countdown — the car is held still but still simulated.
   */
  update(dt: number, nowMs: number, racing: boolean): GameEvent[] {
    const events: GameEvent[] = []
    const c = this.controller

    if (this.respawnMs > 0) {
      this.respawnMs -= dt * 1000
      let respawnAt: { pos: Vec3; yaw: number } | undefined
      if (this.respawnMs <= 0) {
        respawnAt = this.respawnSpot()
        events.push({ t: 'respawn', id: this.id })
      }
      c.hold(dt, respawnAt)
      return events
    }

    for (const h of c.step(dt, nowMs, racing)) this.award(h, events)

    // Everything below reads the car as the controller found it at the start of the tick.
    this.recover(
      {
        pos: c.pos,
        up: c.up,
        linvel: c.linvel,
        speed: c.speed,
        grounded: c.grounded,
        inverted: c.inverted,
        tricking: c.tricking,
        throttle: racing && hasBit(c.input, InputBit.Throttle),
        brake: racing && hasBit(c.input, InputBit.Brake)
      },
      dt,
      racing
    )

    // --- Checkpoints ---
    if (racing && !this.finished) {
      const next = this.nextCheckpoint()
      if (pointInBox(c.pos, this.checkpoints[next])) this.passCheckpoint(next, nowMs, events)
    }

    return events
  }

  toState(): CarState {
    const c = this.controller
    const v = c.vehicle
    return {
      id: this.id,
      pos: v.position(),
      rot: v.rotation(),
      vel: v.linvel(),
      steer: c.steer,
      spin: c.spin,
      susp: c.suspension(),
      flags: c.flags() | this.raceFlags(),
      charge: c.charge,
      lap: this.lap,
      cp: this.cp,
      rank: this.rank,
      score: this.score
    }
  }
}
