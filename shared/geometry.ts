/**
 * Trigger overlap tests.
 *
 * Checkpoints, boost pads and the invert zone are oriented boxes and the car is tested
 * as a point. Triggers are at least 2.5 m thick along the direction of travel while a car
 * covers ~0.53 m per tick at boost speed, so a point test cannot be tunnelled through.
 *
 * Shared because the car controller tests boost pads and the invert zone, and the server's
 * race rules test checkpoints and the road. The box's inverse rotation is rebuilt on every
 * call rather than cached by box: `shared/` keeps no module state, and a handful of trig
 * calls per test costs nothing next to a physics step.
 */

import { quatConjugate, quatFromEulerDegrees, quatRotate, type Vec3 } from './math'
import type { Euler } from './tracks'

type OrientedBox = { pos: Vec3; size: Vec3; rot: Euler }

export function pointInBox(p: Vec3, box: OrientedBox, margin: Vec3 = { x: 0, y: 0, z: 0 }): boolean {
  const inverse = quatConjugate(quatFromEulerDegrees(box.rot[0], box.rot[1], box.rot[2]))
  const local = quatRotate(inverse, {
    x: p.x - box.pos.x,
    y: p.y - box.pos.y,
    z: p.z - box.pos.z
  })
  return (
    Math.abs(local.x) <= box.size.x / 2 + margin.x &&
    Math.abs(local.y) <= box.size.y / 2 + margin.y &&
    Math.abs(local.z) <= box.size.z / 2 + margin.z
  )
}
