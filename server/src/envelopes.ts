/**
 * The envelopes a reported car is held to (protocol v4, docs/contracts/protocol.md): the
 * tolerances, all in one place, and the geometry the checks need.
 *
 * Each figure says what honest driving it has to let through. The client runs the same
 * controller and the same world as the bots, so "honest" was measured on them: the bots'
 * laps in `harness.ts`, the set pieces in `feature-tests.ts`, and the honest laps in
 * `validation-tests.ts`, which have to come through with no infraction at all.
 */

import { CAR, CHARGE, GRAVITY, TICK_RATE } from '../../shared/constants'
import { quatConjugate, quatFromEulerDegrees, quatRotate, type Quat, type Vec3 } from '../../shared/math'
import { checkpointsOf, type Track } from '../../shared/tracks'

export const TOLERANCE = {
  /**
   * Envelope 1, speed: the fastest a car can go, 10 % over. Not the road boost's 40 m/s the
   * contract names but the boost in the air, which pushes along the nose up to
   * `airBoostTopSpeed` with the fall on top: `jump @ 30 m/s air boost` in test:features
   * reaches 44.7 m/s and the corkscrew 44.2, both over 40 × 1.1.
   */
  speedLimit: CAR.airBoostTopSpeed * 1.1,
  /**
   * Envelope 1, vertical: off the ground, upward speed only comes from the thrusters
   * (gravity off and 10.8 m/s²), inverted gravity (16 m/s² up in the ceiling zone) and the
   * boost along a nose pointing up (13.3 m/s²), all three at once at worst. A collision can
   * take vertical speed away but, bar a bounce, not add it, which `airClimbSlack` covers.
   */
  airClimbAccel: CAR.thrusterForce / CAR.mass - GRAVITY + CAR.airBoostForce / CAR.mass + 2,
  airClimbSlack: 2,
  /**
   * A sample that says its wheels touch something has to be this close to something solid,
   * per axis, beyond the box: chassis half height, spring travel and wheel, rounded up.
   * Without it, claiming `Grounded` would switch the vertical check off.
   */
  groundReach: 3,
  /**
   * Envelope 2, continuity: metres over the faster of the two samples' speeds times the time
   * between them. It covers the wire's rounding (a centimetre) and what the speed does within
   * the interval; half a metre, as it was, let a client that reported standing still creep
   * along at 15 m/s.
   */
  continuitySlack: 0.1,
  /** Envelope 3: longer than this in the air, without a break, is a forced respawn. */
  maxAirborneMs: 6000,
  /**
   * Envelope 4, checkpoints: the quickest time between two is the racing line's length
   * between them over `speedLimit`, times this. The line runs down the middle of the road
   * and a driver takes the inside of every corner, so its length is not the shortest way.
   * Measured: the shortest way there can be is the straight line from one checkpoint to the
   * next, 0.79 of the racing line at least (SKYLINE 6 to 7; CITY 7 to 8 is 0.80), and no
   * honest car keeps up more than the air boost's 44 m/s, so no honest time can come under
   * 0.79 × 48.4 / 44 = 0.87 of the line's length over `speedLimit`. The bots, which keep to
   * the line, never come under 1.60. This leaves 8 % under the 0.87, and still catches a run
   * that squeezes continuity's tenth of a metre a sample into 50 m/s and more.
   */
  checkpointPathFactor: 0.8,
  /** Envelope 5, charge: how far over the server's ledger a reported battery may be. */
  chargeSlack: 0.05,
  /**
   * Envelope 5: the ledger credits a boost pad when the segment between two samples passes
   * within this of the pad. The car's path between two samples is not quite the straight
   * line between them, by a centimetre or so through the tightest corner at speed.
   */
  padMargin: 0.5,
  /**
   * Envelope 5: a reward stays in the ledger this long after the server credited it, even if
   * the reported battery does not show it yet (see `ReportedCar.chargeBound`).
   */
  creditCarryTicks: 20,
  /**
   * Envelope 6, clock: when it is judged, a sample's tick is within this window of the
   * room's. No limit on the rate: after a stall the client skips forward, which only adds
   * time to its lap. The lower bound is what stops driving in slow motion: a client that
   * simulates slowly has to skip forward every two seconds at most, and every skip gives
   * back the time the slow motion saved.
   */
  maxLeadTicks: TICK_RATE,
  maxLagTicks: 2 * TICK_RATE,
  /**
   * Envelope 7, the start: from the grid fix to the GO the car stays within this of its slot,
   * across the ground (it settles on its springs, so not zero). Samples from
   * `startExemptTicks` before the GO are free: the client works the GO out for itself and
   * may round it a tick early.
   */
  startDrift: 0.2,
  startExemptTicks: 2,
  /** Three infractions within five seconds: a `fix` back to the last accepted state. */
  infractionsForFix: 3,
  infractionWindowMs: 5000,
  /**
   * How long a sample waits for the `in` that carries its tick's keys, in ms of the room's
   * clock. The client sends its state inside the step and its keys at the end of the frame,
   * so the keys trail the state by a frame; past this the sample is judged on the keys the
   * server has. Wall time and not ticks: catching up after a stall the room runs several
   * ticks back to back, and the `in` already waiting behind them must still count.
   */
  sampleWaitMs: 100,
  /**
   * After a client takes a `fix`, samples from before it took it may still be on the wire.
   * For this long a sample that does not follow the last accepted one but does follow the
   * fix is the client starting over from it, not a teleport.
   */
  fixGraceTicks: 2 * TICK_RATE,
  /** Samples kept waiting at most, and keys kept: a client cannot grow them without bound. */
  maxQueuedSamples: 64,
  maxKeptInputs: 600
} as const

/** The most the battery can gain in one second, whatever the car is doing: a full drift. */
export const MAX_REGEN_PER_SECOND = Math.max(CHARGE.driftRegenPerSecond, CHARGE.regenBrakingPerSecond, CHARGE.regenPerSecond)

type Box = { pos: Vec3; size: Vec3; rot: [number, number, number] }

/**
 * Inverse rotations of the boxes tested every sample. `shared/geometry.ts` rebuilds it per
 * call to keep `shared/` free of module state; the server is free to remember it.
 */
const inverses = new WeakMap<object, Quat>()

function inverseOf(box: Box): Quat {
  let q = inverses.get(box)
  if (!q) {
    q = quatConjugate(quatFromEulerDegrees(box.rot[0], box.rot[1], box.rot[2]))
    inverses.set(box, q)
  }
  return q
}

function toLocal(box: Box, p: Vec3): Vec3 {
  return quatRotate(inverseOf(box), { x: p.x - box.pos.x, y: p.y - box.pos.y, z: p.z - box.pos.z })
}

/**
 * Where the segment from `a` to `b` first enters `box` (grown by `margin` on every side),
 * as a fraction of the way from `a`, or null if it never does. 0 when `a` is already in.
 */
export function segmentEntry(a: Vec3, b: Vec3, box: Box, margin = 0): number | null {
  const la = toLocal(box, a)
  const lb = toLocal(box, b)
  let enter = 0
  let exit = 1
  for (const axis of ['x', 'y', 'z'] as const) {
    const half = box.size[axis] / 2 + margin
    const from = la[axis]
    const d = lb[axis] - from
    if (Math.abs(d) < 1e-9) {
      if (Math.abs(from) > half) return null
      continue
    }
    let t1 = (-half - from) / d
    let t2 = (half - from) / d
    if (t1 > t2) [t1, t2] = [t2, t1]
    enter = Math.max(enter, t1)
    exit = Math.min(exit, t2)
    if (enter > exit) return null
  }
  return enter
}

/** Whether `p` is inside `box` grown by `margin` per axis; `pointInBox` with a cached rotation. */
export function insideBox(p: Vec3, box: Box, margin = 0): boolean {
  const l = toLocal(box, p)
  return (
    Math.abs(l.x) <= box.size.x / 2 + margin &&
    Math.abs(l.y) <= box.size.y / 2 + margin &&
    Math.abs(l.z) <= box.size.z / 2 + margin
  )
}

/**
 * The fewest ticks a car can take from each checkpoint to the next (`[i]` is from `i` to
 * `i + 1`): the racing line's length between them, discounted for the inside of the corners,
 * at `speedLimit`.
 */
export function checkpointMinTicks(track: Track): number[] {
  const line = track.centreline
  const along: number[] = [0]
  for (let i = 1; i <= line.length; i++) {
    const a = line[i - 1].pos
    const b = line[i % line.length].pos
    along.push(along[i - 1] + Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z))
  }
  const lap = along[line.length]
  const nearest = (p: Vec3): number => {
    let best = 0
    let bestSq = Infinity
    for (let i = 0; i < line.length; i++) {
      const q = line[i].pos
      const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2 + (q.z - p.z) ** 2
      if (d < bestSq) {
        bestSq = d
        best = i
      }
    }
    return best
  }
  const at = checkpointsOf(track).map((cp) => along[nearest(cp.pos)])
  return at.map((from, i) => {
    const to = at[(i + 1) % at.length]
    const metres = (((to - from) % lap) + lap) % lap
    return ((metres * TOLERANCE.checkpointPathFactor) / TOLERANCE.speedLimit) * TICK_RATE
  })
}
