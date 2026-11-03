/**
 * A client's own car, simulated headless the way the scene does it (protocol v4): the shared
 * controller over a world holding the circuit and nothing else, a local tick, `in` with every
 * step's keys, `st` with the state every other step, and a `fix` applied without argument.
 * It follows `scene/src/own-car.ts` step for step, so the server can be exercised against a
 * client that behaves like the real one: by `test-client.ts` over a socket, and by
 * `validation-tests.ts` with no network at all.
 *
 * The keys come from a `BotDriver` on the car's own state. `cheat` breaks one envelope on
 * purpose, to see the server catch it.
 */

import { CarController } from '../../shared/car-controller'
import { INPUT_REDUNDANCY, SNAPSHOT_RATE, TICK_DT, TICK_MS, TICK_RATE } from '../../shared/constants'
import { pointInBox } from '../../shared/geometry'
import { quatRotate, yawDegrees, type Vec3 } from '../../shared/math'
import { createWorld } from '../../shared/physics'
import type { PhysicsWorld } from '../../shared/physics/types'
import {
  CarFlag,
  decodeCar,
  encodeOwnState,
  type ClientMessage,
  type FixReason,
  type RacePhase,
  type ServerMessage,
  type WireInput,
  type WireOwnState
} from '../../shared/protocol'
import { checkpointsOf, isTrackId, TRACK_IDS, trackById, type Track, type Trigger } from '../../shared/tracks'
import { BOT_SKILLS, BotDriver } from './bot-driver'

export type Cheat = 'speed' | 'teleport' | 'clock' | 'charge' | 'cp' | 'jumpstart' | 'slowmo'
export const CHEATS: Cheat[] = ['speed', 'teleport', 'clock', 'charge', 'cp', 'jumpstart', 'slowmo']
/** CHEAT=jumpstart: the keys go on this long before the GO. */
const JUMPSTART_TICKS = 2 * TICK_RATE

type Fix = Extract<ServerMessage, { t: 'fix' }>

/** Fixed steps per `st`: the state goes out at the snapshot rate, 30 Hz. */
const STEPS_PER_STATE = TICK_RATE / SNAPSHOT_RATE

export class SimClient {
  /** The tick the next step runs at. Null until the clock has been started. */
  tick: number | null = null
  id = -1
  private track: Track | null = null
  private world: PhysicsWorld | null = null
  private controller: CarController | null = null
  private readonly driver = new BotDriver(BOT_SKILLS[0], trackById(TRACK_IDS[0]).centreline)
  private awaitingFix = true
  private pendingFix: Fix | null = null
  private ignoreRespawning = false
  private phase: RacePhase = 'lobby'
  private goTick: number | null = null
  private serverFlags = 0
  private stepsSinceState = 0
  private lastState: WireOwnState | null = null
  private unsent: WireInput[] = []
  private sent: WireInput[][] = []
  private respawnAsked = false
  private checkpoints: Trigger[] = []
  private nextCp = 0
  private cpCount = -1
  private lastCheatTick = 0
  private slowmo = 0

  readonly stats = {
    fixes: { grid: 0, respawn: 0, envelope: 0 } as Record<FixReason, number>,
    steps: 0,
    states: 0,
    lap: 0,
    cp: -1,
    rank: 0,
    score: 0,
    charge: 0,
    flags: 0,
    pos: { x: 0, y: 0, z: 0 } as Vec3,
    speed: 0,
    /** When this car really crossed each checkpoint, by the bots' point test, in client ms. */
    crossings: [] as { cp: number; ms: number }[]
  }

  constructor(
    private readonly send: (message: ClientMessage) => void,
    readonly cheat: Cheat | null = null
  ) {}

  get car(): CarController | null {
    return this.controller
  }

  /** Starts the clock on `tick`: the server's at the welcome plus half a round trip, as the scene does. */
  startClock(tick: number): void {
    this.tick = tick
  }

  onMessage(message: ServerMessage): void {
    switch (message.t) {
      case 'welcome': {
        this.id = message.id
        this.awaitingFix = true
        this.pendingFix = null
        this.tick = null
        const current = TRACK_IDS.find((id) => trackById(id).id === message.trackId)
        if (current === undefined) throw new Error(`server runs track ${message.trackId}, not one of ours`)
        this.ensureWorld(trackById(current))
        this.drop()
        break
      }
      case 'fix':
        this.pendingFix = message
        this.stats.fixes[message.reason]++
        this.drop()
        break
      case 's': {
        this.phase = message.race.phase
        this.goTick = message.race.phase === 'countdown' ? message.tick + Math.ceil(message.race.phaseMs / TICK_MS) : null
        if (isTrackId(message.race.track)) this.ensureWorld(trackById(message.race.track))
        for (const wire of message.cars) {
          const car = decodeCar(wire)
          if (car.id !== this.id) continue
          this.serverFlags = car.flags
          this.stats.lap = car.lap
          this.stats.cp = car.cp
          this.stats.rank = car.rank
          this.stats.score = car.score
        }
        if ((this.serverFlags & CarFlag.Respawning) === 0) this.respawnAsked = false
        break
      }
    }
  }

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
    this.checkpoints = checkpointsOf(track)
    this.driver.follow(track.centreline)
  }

  /**
   * Moves the clock on by `ticks` without simulating them, as the scene does after a stall:
   * the car stays where it was, which is what happened while nothing ran, and nothing is
   * reported for those ticks. Only ever forward.
   */
  skip(ticks: number): void {
    if (this.tick === null || ticks <= 0) return
    this.tick += ticks
  }

  /** One fixed tick, in the server's order: input, controller (`step` or `hold`), world. */
  step(): void {
    if (this.tick === null) return
    // CHEAT=slowmo: half the steps it is asked for, and never a skip to make up for it.
    if (this.cheat === 'slowmo' && this.slowmo++ % 2 === 1) return
    const c = this.controller
    const world = this.world
    const fix = this.pendingFix
    this.pendingFix = null
    if (c === null || world === null || (fix === null && this.awaitingFix)) {
      this.advance()
      return
    }

    if (fix?.reason === 'respawn') this.ignoreRespawning = true
    const respawning = (this.serverFlags & CarFlag.Respawning) !== 0
    if (!respawning) this.ignoreRespawning = false
    const held = respawning && !this.ignoreRespawning

    // The race as the scene keeps it: the keys from the GO tick it works out from the
    // countdown, zero before it; after `Finished`, the keys still go out but drive nothing.
    const early = this.cheat === 'jumpstart' ? JUMPSTART_TICKS : 0
    const finished = (this.serverFlags & CarFlag.Finished) !== 0
    const racing =
      !finished &&
      (this.phase === 'racing' || (this.phase === 'countdown' && this.goTick !== null && this.tick >= this.goTick - early))
    const bits = held ? 0 : racing || finished ? this.think(c) : 0

    let placed = false
    if (fix !== null) {
      this.awaitingFix = false
      if (this.tick <= fix.tick) this.tick = fix.tick + 1
      placed = true
      if (fix.reason === 'grid') {
        this.driver.reset()
        this.nextCp = 0
        this.cpCount = -1
      }
    }
    c.setInput(bits)
    if (fix !== null && fix.reason !== 'grid') {
      c.hold(TICK_DT, { pos: fix.pos, yaw: yawDegrees(fix.rot) })
      this.place(c, fix)
    } else {
      if (fix !== null) {
        c.reset(fix.pos, yawDegrees(fix.rot))
        this.place(c, fix)
      }
      if (held) c.hold(TICK_DT)
      else c.step(TICK_DT, this.tick * TICK_MS, racing)
    }
    world.step()
    if (racing) this.cheatAfterStep(c)
    this.stats.steps++

    this.unsent.push([this.tick, bits])
    this.watchCheckpoints(c, racing)
    this.record(c, placed)
    this.advance()
  }

  private advance(): void {
    this.tick!++
    // CHEAT=clock: one tick in twenty is skipped, so the reported clock runs 5 % fast.
    if (this.cheat === 'clock' && this.tick! % 20 === 0) this.tick!++
  }

  /** The bot's keys, from our own car. It asks for a respawn as a player would, with the key. */
  private think(c: CarController): number {
    return this.driver.think({
      vehicle: c.vehicle,
      charge: c.charge,
      requestRespawn: () => {
        if (this.respawnAsked) return
        this.respawnAsked = true
        this.send({ t: 'respawn' })
      }
    })
  }

  private place(c: CarController, fix: Fix): void {
    c.vehicle.setRotation(fix.rot)
    c.vehicle.setLinvel(fix.vel)
    c.charge = fix.charge
  }

  /** The bots' point test on our own car, to compare the server's interpolated times with. */
  private watchCheckpoints(c: CarController, racing: boolean): void {
    if (!racing || this.checkpoints.length === 0) return
    const pos = c.vehicle.position()
    if (!pointInBox(pos, this.checkpoints[this.nextCp])) return
    this.cpCount++
    // The state after step T is where step T + 1 starts, which is when a bot's test sees it.
    this.stats.crossings.push({ cp: this.nextCp, ms: (this.tick! + 1) * TICK_MS })
    this.nextCp = (this.nextCp + 1) % this.checkpoints.length
  }

  /** CHEAT: the physical ones, done to the car itself so the report stays self-consistent. */
  private cheatAfterStep(c: CarController): void {
    const v = c.vehicle
    const tick = this.tick!
    switch (this.cheat) {
      case 'speed': {
        // A stronger car: past the honest top speed and on up to 60 m/s.
        const vel = v.linvel()
        const speed = Math.hypot(vel.x, vel.y, vel.z)
        if (speed > 10 && speed < 60) v.setLinvel({ x: vel.x * 1.02, y: vel.y, z: vel.z * 1.02 })
        break
      }
      case 'teleport':
        // Ten metres along the road every two seconds.
        if (tick - this.lastCheatTick > 2 * TICK_RATE) {
          this.lastCheatTick = tick
          this.jump(c, 10)
        }
        break
      case 'charge':
        // A battery that never runs down.
        c.charge = 1
        break
      case 'cp':
        // Straight into the next checkpoint, a moment after passing one.
        if (this.cpCount >= 0 && tick - this.lastCheatTick > 3 * TICK_RATE) {
          const cp = this.checkpoints[this.nextCp]
          const pos = v.position()
          if (Math.hypot(cp.pos.x - pos.x, cp.pos.z - pos.z) < 160) {
            this.lastCheatTick = tick
            this.moveTo(c, { x: cp.pos.x, y: pos.y, z: cp.pos.z })
          }
        }
        break
    }
  }

  private jump(c: CarController, metres: number): void {
    const v = c.vehicle
    const pos = v.position()
    const nose = quatRotate(v.rotation(), { x: 0, y: 0, z: 1 })
    this.moveTo(c, { x: pos.x + nose.x * metres, y: pos.y, z: pos.z + nose.z * metres })
  }

  private moveTo(c: CarController, to: Vec3): void {
    const v = c.vehicle
    const rot = v.rotation()
    const vel = v.linvel()
    v.reset(to, yawDegrees(rot))
    v.setRotation(rot)
    v.setLinvel(vel)
  }

  private record(c: CarController, placed: boolean): void {
    const v = c.vehicle
    const pos = v.position()
    const vel = v.linvel()
    this.stats.pos = pos
    this.stats.speed = Math.hypot(vel.x, vel.y, vel.z)
    this.stats.charge = c.charge
    this.stats.flags = c.flags()
    if (placed) this.stepsSinceState = STEPS_PER_STATE - 1
    if (++this.stepsSinceState < STEPS_PER_STATE) return
    this.stepsSinceState = 0
    const state = encodeOwnState({
      tick: this.tick!,
      pos,
      rot: v.rotation(),
      vel,
      steer: c.steer,
      spin: c.spin,
      susp: c.suspension(),
      flags: c.flags(),
      charge: c.charge
    })
    this.stats.states++
    this.send({ t: 'st', s: this.lastState ? [this.lastState, state] : [state] })
    this.lastState = state
  }

  /** `in`: the keys stepped since the last one, with the last few sends repeated. */
  flushInputs(): void {
    if (this.unsent.length === 0) return
    this.sent.push(this.unsent)
    this.unsent = []
    if (this.sent.length > INPUT_REDUNDANCY) this.sent.shift()
    const payload: WireInput[] = []
    for (const batch of this.sent) for (const input of batch) payload.push(input)
    this.send({ t: 'in', i: payload })
  }

  private drop(): void {
    this.unsent = []
    this.sent = []
    this.lastState = null
  }
}
