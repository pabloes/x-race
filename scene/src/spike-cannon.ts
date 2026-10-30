/**
 * Measurement: what does it cost the scene to simulate its own car?
 *
 * Builds the real thing, not a stand-in: the shared physics world for the active circuit
 * (every static box the server has, through `createWorld`) and the real car driven by the
 * shared controller (`shared/car-controller.ts`), the same code the server runs. The car is
 * driven by synthetic keys (see `keys`): throttle and left or right along the racing line,
 * with a hop on the thrusters and two seconds of boost every ten. It is stepped at the
 * game's fixed 60 Hz, as many steps per frame as the frame owes, the way a client that
 * simulates its own car will step it.
 *
 * Reported on the HUD (bottom right) and in the console, every two seconds:
 *
 *  - **ms/step**: controller plus `world.step()` for one 60 Hz tick, average and worst;
 *  - **% CPU**: the share of wall-clock time spent stepping, which is what it takes from
 *    the frame rate;
 *  - **build**: what `createWorld` cost for this circuit, once, at start;
 *  - the box count and the frame rate while it runs.
 *
 * Nothing is drawn and nothing is sent: the car on screen is still the server's. There is
 * no rollback measurement, because the car this will become is not reconciled.
 *
 * To take the measurement, set `SPIKE_CANNON` below to `true`, run the scene
 * (`npm run scene`) and read the line at the bottom right of the HUD. Put it back to
 * `false` before committing.
 */

import { engine } from '@dcl/sdk/ecs'
import { CarController } from '../../shared/car-controller'
import { RACE, TICK_DT } from '../../shared/constants'
import { quatConjugate, quatRotate, vdot, type Vec3 } from '../../shared/math'
import { createWorld } from '../../shared/physics'
import type { PhysicsWorld } from '../../shared/physics/types'
import { InputBit } from '../../shared/protocol'
import { lineOffset, spawnHeightAt, type Track } from '../../shared/tracks'
import { activeTrack } from './active-track'
import { hud } from './ui'

/**
 * Flip to true to take the measurement. It is off by default because the spike costs
 * frames by construction, and a frame lost here is input latency everywhere else.
 */
export const SPIKE_CANNON = false

const UP: Vec3 = { x: 0, y: 1, z: 0 }

/** Steps a single frame may owe before the rest is dropped, so a stall cannot snowball. */
const MAX_STEPS_PER_FRAME = 4
/** Seconds between reports. */
const REPORT_SECONDS = 2
/** Length of the key script; it repeats for as long as the measurement runs. */
const SCRIPT_SECONDS = 10
/** Pace the follower holds outside the boost window, m/s: fast, but slow enough to corner. */
const CRUISE_SPEED = 22

/**
 * Synthetic keys: throttle, and left or right to follow the racing line, plus a scripted
 * hop on the thrusters and a stretch of boost every lap of the script. Following the line
 * matters for the number: a car that weaves blindly from the grid is in a barrier within
 * three seconds and on its roof soon after, which is not the car being asked about. The
 * thrust and boost hints on the line are honoured too, so the car flies the gaps instead
 * of falling into them.
 */
function keys(s: Spike): number {
  const track = s.track
  const v = s.car.vehicle
  const pos = v.position()
  const rot = v.rotation()
  const line = lineOffset(track, pos, s.lineIndex)
  s.lineIndex = line.index
  const path = track.centreline
  const target = path[(line.index + 6) % path.length].pos
  const local = quatRotate(quatConjugate(rot), { x: target.x - pos.x, y: target.y - pos.y, z: target.z - pos.z })
  const error = Math.atan2(local.x, Math.max(Math.hypot(local.y, local.z), 0.5))
  const yawRate = vdot(v.angvel(), quatRotate(rot, UP))
  let bits = 0
  if (error / 0.6 - yawRate > 0.08) bits |= InputBit.Right
  else if (error / 0.6 - yawRate < -0.08) bits |= InputBit.Left
  const hint = path[line.index].hint
  const boostWindow = s.scriptTime >= 7 && s.scriptTime < 9
  if (v.forwardSpeed() < CRUISE_SPEED || boostWindow || hint === 'boost') bits |= InputBit.Throttle
  if (boostWindow || hint === 'boost') bits |= InputBit.Boost
  if ((s.scriptTime >= 4 && s.scriptTime < 4.3) || hint === 'thrust') bits |= InputBit.Thrust
  return bits
}

/**
 * Puts a car that has come to grief back on the line, where it was: off the circuit, below
 * it or on its roof for a second. The race rules do this in the game; here it only keeps
 * the measurement about a car that is driving.
 */
function recover(s: Spike): void {
  const c = s.car
  const lost = c.pos.y < RACE.killY || lineOffset(s.track, c.pos, s.lineIndex).distance > 25
  // Upside down is only trouble outside the ceiling run, where it is the point.
  s.troubleTicks = lost || (c.up.y < 0 && !c.inverted) ? s.troubleTicks + 1 : 0
  if (s.troubleTicks < 60) return
  s.troubleTicks = 0
  const point = s.track.centreline[s.lineIndex]
  const yaw = (Math.atan2(point.dir.x, point.dir.z) * 180) / Math.PI
  c.reset({ x: point.pos.x, y: spawnHeightAt(s.track, point.pos.x, point.pos.z, yaw), z: point.pos.z }, yaw)
  c.charge = 1
  s.recoveries++
}

type Spike = {
  track: Track
  world: PhysicsWorld
  car: CarController
  lineIndex: number
  troubleTicks: number
  recoveries: number
  boxes: number
  buildMs: number
  tick: number
  owed: number
  scriptTime: number
  stepMs: number
  worstMs: number
  steps: number
  elapsed: number
  frames: number
}

let spike: Spike | null = null

function build(): Spike {
  const track = activeTrack()
  const start = Date.now()
  const world = createWorld(track)
  const buildMs = Date.now() - start
  const spawn = track.spawns[0]
  const car = new CarController(track, world.createVehicle(spawn.pos, spawn.yaw))
  car.reset(spawn.pos, spawn.yaw)
  car.charge = 1
  const boxes = track.surfaces.length + track.obstacles.length
  console.log(`[spike] ${track.id}: world with ${boxes} static boxes built in ${buildMs} ms`)
  return {
    track,
    world,
    car,
    lineIndex: 0,
    troubleTicks: 0,
    recoveries: 0,
    boxes,
    buildMs,
    tick: 0,
    owed: 0,
    scriptTime: 0,
    stepMs: 0,
    worstMs: 0,
    steps: 0,
    elapsed: 0,
    frames: 0
  }
}

function system(dt: number): void {
  if (!spike) return
  // The room may switch circuit on a vote; the measurement follows it, so both circuits
  // can be read in one preview without restarting the scene.
  if (activeTrack() !== spike.track) {
    spike.world.dispose()
    spike = build()
  }
  const s = spike
  s.elapsed += dt
  s.frames++
  s.owed = Math.min(s.owed + dt / TICK_DT, MAX_STEPS_PER_FRAME)

  while (s.owed >= 1) {
    s.owed -= 1
    if (s.scriptTime >= SCRIPT_SECONDS) {
      // A full battery every lap of the script, so the boost and the hop always have it.
      s.scriptTime = 0
      s.car.charge = 1
    }
    s.car.setInput(keys(s))
    const start = Date.now()
    s.car.step(TICK_DT, (s.tick * 1000) / 60, true)
    s.world.step()
    const ms = Date.now() - start
    s.stepMs += ms
    if (ms > s.worstMs) s.worstMs = ms
    s.steps++
    s.tick++
    s.scriptTime += TICK_DT
    recover(s)
  }

  if (s.elapsed >= REPORT_SECONDS) {
    const perStep = s.stepMs / Math.max(s.steps, 1)
    const cpu = (s.stepMs / (s.elapsed * 1000)) * 100
    // Straight onto the HUD: the scene's console does not reach the terminal running the
    // preview, and the whole point of this file is a number someone can read.
    hud.spike =
      `car sim ${perStep.toFixed(2)} ms/step (worst ${s.worstMs} ms) · ${cpu.toFixed(1)}% CPU · ` +
      `build ${s.buildMs} ms · ${s.boxes} boxes · ${(s.frames / s.elapsed).toFixed(0)} fps`
    console.log(`[spike] ${hud.spike} · ${s.steps} steps · ${s.recoveries} recoveries so far`)
    s.stepMs = 0
    s.worstMs = 0
    s.steps = 0
    s.elapsed = 0
    s.frames = 0
  }
}

/** Starts the measurement. Safe to call: a failure is reported, not thrown. */
export function startCannonSpike(): void {
  try {
    spike = build()
    engine.addSystem(system, 1)
  } catch (error) {
    hud.spike = 'the shared car simulation does NOT start in the scene'
    console.log(`[spike] the shared car simulation does not start in the scene: ${String(error)}`)
  }
}
