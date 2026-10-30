/**
 * One car in a race, on one fixed tick: the race rules on top of the shared car controller.
 *
 * The controller (`shared/car-controller.ts`) turns key bits into forces and owns the
 * car's physical state and its battery; it is the same code the scene runs. What lives
 * here only reads that state to produce race events: checkpoints and laps, respawns and
 * where they land, trick scoring, and the detectors for a car that is out of the world,
 * off the circuit, on its roof or wedged.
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

export class CarSim {
  readonly controller: CarController
  /** The circuit and what this car tests against every tick, kept apart from the Track. */
  private track!: Track
  private checkpoints: Trigger[] = []
  private drivableSurfaces: Surface[] = []

  lap = 0
  /** Checkpoint index last passed, counting continuously across laps. */
  cpTotal = -1
  /** Checkpoint index within the current lap. */
  cp = -1
  rank = 1
  score = 0
  finished = false
  finishedAtMs = 0
  bestLapMs = 0
  lapStartMs = 0
  private restingMs = 0
  private stuckMs = 0
  private respawnMs = 0
  private offCircuitCheckMs = 0
  private offCircuitMs = 0
  private lastSurface = 0

  constructor(
    readonly id: number,
    public name: string,
    vehicle: Vehicle,
    private spawn: { pos: Vec3; yaw: number },
    track: Track
  ) {
    this.controller = new CarController(track, vehicle)
    this.setTrack(track, vehicle)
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

  /**
   * Moves the car onto another circuit: a new circuit is a new physics world, so the
   * chassis comes with it. Progress is the caller's to reset with `resetForRace`.
   */
  setTrack(track: Track, vehicle: Vehicle): void {
    this.track = track
    this.controller.setTrack(track, vehicle)
    this.checkpoints = checkpointsOf(track)
    this.drivableSurfaces = track.surfaces.filter((surface) =>
      surface.kind === 'road' || surface.kind === 'ramp' || surface.kind === 'ceiling' || surface.kind === 'startline'
    )
    this.offCircuitCheckMs = 0
    this.offCircuitMs = 0
    this.lastSurface = 0
  }

  setInput(bits: number): void {
    this.controller.setInput(bits)
  }

  /** Puts the car back on the grid and clears all per-race progress. */
  resetForRace(spawn: { pos: Vec3; yaw: number }, nowMs: number): void {
    // Kept, so a respawn before the first checkpoint goes back to this grid slot.
    this.spawn = spawn
    this.controller.reset(spawn.pos, spawn.yaw)
    this.lap = 0
    this.cp = -1
    this.cpTotal = -1
    this.score = 0
    this.finished = false
    this.finishedAtMs = 0
    this.bestLapMs = 0
    this.lapStartMs = nowMs
    this.restingMs = 0
    this.stuckMs = 0
    this.respawnMs = 0
    this.offCircuitCheckMs = 0
    this.offCircuitMs = 0
    this.lastSurface = 0
  }

  requestRespawn(): void {
    if (this.respawnMs <= 0) this.respawnMs = RACE.respawnDelayMs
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
        respawnAt = { pos: spot, yaw: point.yaw }
        this.restingMs = 0
        this.stuckMs = 0
        this.offCircuitCheckMs = 0
        this.offCircuitMs = 0
        events.push({ t: 'respawn', id: this.id })
      }
      c.hold(dt, respawnAt)
      return events
    }

    for (const h of c.step(dt, nowMs, racing)) this.award(h, events)

    // Everything below reads the car as the controller found it at the start of the tick.
    const pos = c.pos
    const absSpeed = Math.abs(c.speed)
    const throttle = racing && hasBit(c.input, InputBit.Throttle)
    const brake = racing && hasBit(c.input, InputBit.Brake)

    // --- Recovery ---
    if (pos.y < RACE.killY || pos.y > this.track.extent) {
      this.requestRespawn()
    }
    if (racing) {
      this.offCircuitCheckMs += dt * 1000
      if (this.offCircuitCheckMs >= RACE.offCircuitCheckMs) {
        const elapsed = this.offCircuitCheckMs
        this.offCircuitCheckMs = 0
        let onCircuit = false
        const count = this.drivableSurfaces.length
        for (let offset = 0; offset < count; offset++) {
          const index = (this.lastSurface + offset) % count
          if (pointInBox(pos, this.drivableSurfaces[index], RACE.offCircuitMargin)) {
            this.lastSurface = index
            onCircuit = true
            break
          }
        }
        this.offCircuitMs = onCircuit ? 0 : this.offCircuitMs + elapsed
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
    if (c.grounded && absSpeed < 1.5 && (throttle || brake) && !c.tricking) {
      this.stuckMs += dt * 1000
      if (this.stuckMs > TRICK.stuckResetMs) this.requestRespawn()
    } else {
      this.stuckMs = 0
    }

    // --- Checkpoints ---
    if (racing && !this.finished) {
      const next = (this.cp + 1) % this.checkpoints.length
      if (pointInBox(pos, this.checkpoints[next])) {
        this.cp = next
        this.cpTotal++
        events.push({ t: 'cp', id: this.id, cp: next })
        if (next === 0 && this.cpTotal > 0) {
          const lapMs = nowMs - this.lapStartMs
          this.lapStartMs = nowMs
          this.lap++
          const best = this.bestLapMs === 0 || lapMs < this.bestLapMs
          if (best) this.bestLapMs = lapMs
          events.push({ t: 'lap', id: this.id, lap: this.lap, lapMs, best })
        }
      }
    }

    return events
  }

  /** Turns what the controller did into points and the events the clients announce. */
  private award(h: CarHappening, events: GameEvent[]): void {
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

  toState(): CarState {
    const c = this.controller
    const v = c.vehicle
    let flags = c.flags()
    if (this.respawnMs > 0) flags |= CarFlag.Respawning
    if (this.finished) flags |= CarFlag.Finished
    return {
      id: this.id,
      pos: v.position(),
      rot: v.rotation(),
      vel: v.linvel(),
      steer: c.steer,
      spin: c.spin,
      susp: c.suspension(),
      flags,
      charge: c.charge,
      lap: this.lap,
      cp: this.cp,
      rank: this.rank,
      score: this.score
    }
  }
}
