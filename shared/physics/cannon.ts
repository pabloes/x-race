/**
 * The physics engine: cannon-es, behind the `PhysicsWorld` / `Vehicle` seam.
 *
 * cannon-es because it is plain JavaScript, so the same simulation can also run inside the
 * Decentraland scene (QuickJS, no WebAssembly), which is what client-side simulation needs:
 * this file is shared and both sides build the same world from it. The car controller talks
 * to `Vehicle` and never to cannon. Nothing here may use Node.
 *
 * What cannon does that the car's numbers do not expect, handled here rather than at the
 * call site (more next to the code: damping, the engine's sign, the centre of mass, the
 * tyres' side stiffness, the skid plate, the springs):
 *
 *  - **Forces are cleared every step.** Cannon zeroes `body.force` and `body.torque` after
 *    integrating, so a force applied once per tick is exactly a one-tick impulse.
 *  - **There is no per-body gravity scale.** The thrusters switch gravity off for a car,
 *    so it is emulated: the difference between the world's gravity and the car's share of
 *    it is applied as a force each tick.
 *  - **The wheel raycasts hit everything, and miss from inside.** Cannon's vehicle calls
 *    `world.rayTest`, which has no filter and skips back faces, so a wheel would find another
 *    car's roof or a barrier's top and climb it, and a ray starting inside a box (where two
 *    chords of the corkscrew overlap) found nothing at all, dropped the chassis onto the next
 *    chord and stopped a car at 40 m/s dead. Each vehicle casts through `WheelRays` instead.
 */

import * as CANNON from 'cannon-es'
import { CAR, GRAVITY, TICK_DT } from '../constants'
import { quatFromEulerDegrees, quatRotate, type Quat, type Vec3 } from '../math'
import type { Track } from '../tracks'
import type { PhysicsWorld, Vehicle, WheelState } from './types'

/**
 * Damping, translated.
 *
 * The car's damping numbers are rates per second: a value of
 * 3.2 means the velocity decays by `e^-3.2` every second. Cannon instead multiplies the
 * velocity by `(1 - damping)^dt` each step and expects a fraction below one — handed 3.2
 * it computes `(-2.2)^(1/60)`, which is **NaN**, and from there the quaternion, the
 * contacts and the whole world go with it. This is the conversion between the two.
 */
function damping(rate: number): number {
  return Math.min(1 - Math.exp(-rate), 0.999)
}

/**
 * The springs, matched by ride height. Cannon's suspension sits softer than the numbers in
 * CAR were tuned against: with them as they are the car rode 1 cm lower at rest and 2.5 cm
 * lower boosted (springs 33 % compressed instead of 26 %). A quarter more stiffness puts it
 * back within a few millimetres at rest, flat out and boosted.
 */
const SPRING_MATCH = 1.25

/**
 * The chassis' underside, frictionless. At the bottom of the corkscrew the springs are on
 * their stops and the box touches the next chord: with friction that contact took a car
 * from 40 m/s to 2 in a quarter of a second. Elsewhere this is the plate a car scrapes on
 * a hard landing. The rest of the box keeps its grip, so a car on its roof or its side
 * still grinds to a stop.
 */
const SKID_PLATE = 0.2

/**
 * Collision groups. Wheels stand on the track and nothing else: not on barriers (a wheel on
 * a barrier's top lifts that side of the car onto two wheels), not on other cars.
 */
const TRACK_GROUP = 1
const BARRIER_GROUP = 2
const CAR_GROUP = 4

/**
 * What the vehicle sees as its world when it casts a wheel ray: the real world's closest-hit
 * cast, filtered to the track, with back faces kept so that a ray starting inside a box can be
 * told apart from one that misses. That case is reported as contact at the ray's origin, the
 * spring fully compressed, which is what pushes the wheel back out instead of letting the
 * chassis fall into the box.
 */
class WheelRays {
  private readonly direction = new CANNON.Vec3()

  constructor(private readonly world: CANNON.World) {}

  rayTest(from: CANNON.Vec3, to: CANNON.Vec3, result: CANNON.RaycastResult): void {
    this.world.raycastClosest(from, to, { skipBackfaces: false, collisionFilterMask: TRACK_GROUP }, result)
    if (!result.hasHit) return
    to.vsub(from, this.direction)
    this.direction.normalize()
    if (result.hitNormalWorld.dot(this.direction) > 0) {
      result.hitPointWorld.copy(from)
      this.direction.scale(-1, result.hitNormalWorld)
      result.distance = 0
    }
  }
}

/**
 * Cannon's raycast vehicle, with the lateral tyre stiffness it leaves out.
 *
 * `CAR.sideFrictionStiffness` (0.3) is the number that makes this car drift, and cannon-es
 * hard-codes it to 1 (`sideFrictionStiffness2` in its source, not an option). At 1 the tyres
 * hold the car sideways three times as hard: it understeers, and leaned against a barrier it
 * rolls onto it instead of sliding along. This is cannon-es's own `updateFriction` (MIT,
 * itself a port of Bullet's) with the stiffness applied where Bullet applies it, so the slide
 * test sees the scaled impulse too.
 */
class CarRaycastVehicle extends CANNON.RaycastVehicle {
  private readonly forwardWS: CANNON.Vec3[] = []
  private readonly axle: CANNON.Vec3[] = []

  updateFriction(timeStep: number): void {
    const wheels = this.wheelInfos
    const chassis = this.chassisBody
    this.numWheelsOnGround = 0
    for (let i = 0; i < wheels.length; i++) {
      const wheel = wheels[i]
      if (wheel.raycastResult.body) this.numWheelsOnGround++
      wheel.sideImpulse = 0
      wheel.forwardImpulse = 0
      this.forwardWS[i] ??= new CANNON.Vec3()
      this.axle[i] ??= new CANNON.Vec3()
    }

    const projected = new CANNON.Vec3()
    for (let i = 0; i < wheels.length; i++) {
      const wheel = wheels[i]
      const ground = wheel.raycastResult.body
      if (!ground) continue
      const axle = this.axle[i]
      const transform = this.getWheelTransformWorld(i)
      transform.vectorToWorldFrame(AXES[this.indexRightAxis], axle)
      const normal = wheel.raycastResult.hitNormalWorld
      normal.scale(axle.dot(normal), projected)
      axle.vsub(projected, axle)
      axle.normalize()
      normal.cross(axle, this.forwardWS[i])
      this.forwardWS[i].normalize()
      wheel.sideImpulse =
        sideImpulse(chassis, wheel.raycastResult.hitPointWorld, ground, axle) * CAR.sideFrictionStiffness
    }

    let sliding = false
    for (let i = 0; i < wheels.length; i++) {
      const wheel = wheels[i]
      const ground = wheel.raycastResult.body
      let rolling = 0
      wheel.slipInfo = 1
      if (ground) {
        const maxImpulse = wheel.brake ? wheel.brake : 0
        rolling = rollingFriction(chassis, ground, wheel.raycastResult.hitPointWorld, this.forwardWS[i], maxImpulse)
        rolling += wheel.engineForce * timeStep
        wheel.slipInfo *= maxImpulse / rolling
      }
      wheel.forwardImpulse = 0
      wheel.skidInfo = 1
      if (ground) {
        const maximp = wheel.suspensionForce * timeStep * wheel.frictionSlip
        wheel.forwardImpulse = rolling
        const x = (wheel.forwardImpulse * 0.5) / wheel.forwardAcceleration
        const y = wheel.sideImpulse / wheel.sideAcceleration
        const squared = x * x + y * y
        wheel.sliding = false
        if (squared > maximp * maximp) {
          sliding = true
          wheel.sliding = true
          wheel.skidInfo *= maximp / Math.sqrt(squared)
        }
      }
    }
    this.sliding = sliding
    if (sliding) {
      for (const wheel of wheels) {
        if (wheel.sideImpulse !== 0 && wheel.skidInfo < 1) {
          wheel.forwardImpulse *= wheel.skidInfo
          wheel.sideImpulse *= wheel.skidInfo
        }
      }
    }

    for (let i = 0; i < wheels.length; i++) {
      const wheel = wheels[i]
      const at = new CANNON.Vec3()
      wheel.raycastResult.hitPointWorld.vsub(chassis.position, at)
      if (wheel.forwardImpulse !== 0) {
        chassis.applyImpulse(this.forwardWS[i].scale(wheel.forwardImpulse), at)
      }
      if (wheel.sideImpulse !== 0) {
        // Raised or lowered towards the centre of mass by rollInfluence, as in cannon: at 1
        // the push is at the contact patch and rolls the car, at 0 it is level with the mass.
        chassis.vectorToLocalFrame(at, at)
        at.y *= wheel.rollInfluence
        chassis.vectorToWorldFrame(at, at)
        chassis.applyImpulse(this.axle[i].scale(wheel.sideImpulse), at)
      }
    }
  }
}

const AXES = [new CANNON.Vec3(1, 0, 0), new CANNON.Vec3(0, 1, 0), new CANNON.Vec3(0, 0, 1)]

/** The impulse that cancels a fifth of the contact's sideways slip, as cannon computes it. */
function sideImpulse(body: CANNON.Body, at: CANNON.Vec3, ground: CANNON.Body, axle: CANNON.Vec3): number {
  if (axle.lengthSquared() > 1.1) return 0
  const v1 = new CANNON.Vec3()
  const v2 = new CANNON.Vec3()
  body.getVelocityAtWorldPoint(at, v1)
  ground.getVelocityAtWorldPoint(at, v2)
  return (-0.2 * axle.dot(v1.vsub(v2))) / (body.invMass + ground.invMass)
}

/** Cannon's rolling resistance along the wheel, capped by the brake. */
function rollingFriction(body: CANNON.Body, ground: CANNON.Body, at: CANNON.Vec3, along: CANNON.Vec3, max: number): number {
  const v1 = new CANNON.Vec3()
  const v2 = new CANNON.Vec3()
  body.getVelocityAtWorldPoint(at, v1)
  ground.getVelocityAtWorldPoint(at, v2)
  const rel = along.dot(v1.vsub(v2))
  const j = -rel / (impulseDenominator(body, at, along) + impulseDenominator(ground, at, along))
  return Math.max(-max, Math.min(max, j))
}

function impulseDenominator(body: CANNON.Body, at: CANNON.Vec3, normal: CANNON.Vec3): number {
  const r = at.vsub(body.position)
  const m = body.invInertiaWorld.vmult(r.cross(normal))
  return body.invMass + normal.dot(m.cross(r))
}

/** Wheel order matches CAR.wheelAnchors: FL, FR, RL, RR. */
const FRONT_WHEELS = [0, 1]
const REAR_WHEELS = [2, 3]

class CannonVehicle implements Vehicle {
  readonly body: CANNON.Body
  private readonly vehicle: CarRaycastVehicle
  private readonly wheelStates: WheelState[] = []
  private gravityScale = 1

  constructor(
    private readonly world: CANNON.World,
    pos: Vec3,
    yaw: number
  ) {
    const h = CAR.halfExtents
    const q = quatFromEulerDegrees(0, yaw, 0)
    const centre = toCentreOfMass(pos, q)
    this.body = new CANNON.Body({
      mass: CAR.mass,
      position: new CANNON.Vec3(centre.x, centre.y, centre.z),
      quaternion: new CANNON.Quaternion(q.x, q.y, q.z, q.w),
      angularDamping: damping(CAR.angularDamping),
      linearDamping: 0,
      // Cars never touch each other: every client simulates only its own car against the
      // track, and the server's bots have to live in the same world, or a bot would be
      // shoved by a car that, on that car's own screen, drove straight through it.
      collisionFilterGroup: CAR_GROUP,
      collisionFilterMask: TRACK_GROUP | BARRIER_GROUP
    })
    // Cannon has no centre-of-mass offset, so the shape is moved instead: the body origin
    // *is* the centre of mass, and hanging the box above it drops the mass low in the car,
    // which is what stops it tipping over under the arcade downforce. Everything the car is
    // tuned by is relative to the box's centre, so the wheels hang from it too, and
    // `position` and `reset` speak of the box's centre (see `toCentreOfMass`).
    // The box is two: the skid plate along the bottom and the body above it, together the
    // same 1.9 x 0.7 x 4.4 m.
    const body = new CANNON.Box(new CANNON.Vec3(h.x, h.y - SKID_PLATE / 2, h.z))
    body.material = new CANNON.Material({ friction: 0.4, restitution: 0.1 })
    const plate = new CANNON.Box(new CANNON.Vec3(h.x, SKID_PLATE / 2, h.z))
    plate.material = new CANNON.Material({ friction: 0, restitution: 0.1 })
    this.body.addShape(body, new CANNON.Vec3(-CAR.comOffset.x, -CAR.comOffset.y + SKID_PLATE / 2, -CAR.comOffset.z))
    this.body.addShape(plate, new CANNON.Vec3(-CAR.comOffset.x, -CAR.comOffset.y - h.y + SKID_PLATE / 2, -CAR.comOffset.z))
    this.body.updateMassProperties()
    // ...and the inertia the car is tuned around, in place of the one the box implies.
    this.body.inertia.set(CAR.inertia.x, CAR.inertia.y, CAR.inertia.z)
    this.body.invInertia.set(1 / CAR.inertia.x, 1 / CAR.inertia.y, 1 / CAR.inertia.z)
    this.body.updateInertiaWorld(true)

    this.vehicle = new CarRaycastVehicle({
      chassisBody: this.body,
      indexRightAxis: 0,
      indexUpAxis: 1,
      indexForwardAxis: 2
    })
    for (const anchor of CAR.wheelAnchors) {
      this.vehicle.addWheel({
        radius: CAR.wheelRadius,
        directionLocal: new CANNON.Vec3(0, -1, 0),
        axleLocal: new CANNON.Vec3(-1, 0, 0),
        chassisConnectionPointLocal: new CANNON.Vec3(
          anchor.x - CAR.comOffset.x,
          anchor.y - CAR.comOffset.y,
          anchor.z - CAR.comOffset.z
        ),
        suspensionRestLength: CAR.suspensionRestLength,
        suspensionStiffness: CAR.suspensionStiffness * SPRING_MATCH,
        dampingCompression: CAR.suspensionCompression,
        dampingRelaxation: CAR.suspensionRelaxation,
        maxSuspensionTravel: CAR.suspensionMaxTravel,
        maxSuspensionForce: CAR.maxSuspensionForce,
        frictionSlip: CAR.frictionSlip,
        rollInfluence: 0.05,
        customSlidingRotationalSpeed: -30,
        useCustomSlidingRotationalSpeed: true
      })
      this.wheelStates.push({ contact: false, suspension: 0, rotation: 0 })
    }
    // Added by hand rather than with `addToWorld`, which also installs a `preStep` hook
    // that would run the vehicle a second time: the fixed-timestep loop calls
    // `updateVehicle` itself, deliberately, before stepping the world.
    world.addBody(this.body)
    this.vehicle.world = new WheelRays(world) as unknown as CANNON.World
  }

  setSteering(radians: number): void {
    for (const i of FRONT_WHEELS) this.vehicle.setSteeringValue(radians, i)
  }

  setEngineForce(newtons: number): void {
    // Negated: cannon's raycast vehicle drives a wheel *backwards* along the chassis'
    // forward axis for a positive engine force. Measured, not assumed — a positive force
    // sent the car down the straight in reverse at 44 m/s
    // while `forwardSpeed()` reported it as going forwards, so nothing capped it.
    const per = -newtons / 4
    for (let i = 0; i < 4; i++) this.vehicle.applyEngineForce(per, i)
  }

  setBrake(newtons: number): void {
    for (let i = 0; i < 4; i++) this.vehicle.setBrake(newtons, i)
  }

  setRearGrip(frictionSlip: number): void {
    for (const i of REAR_WHEELS) this.vehicle.wheelInfos[i].frictionSlip = frictionSlip
  }

  /** A force held for exactly one step, which is what cannon's own clearing gives us. */
  applyForce(f: Vec3): void {
    this.body.applyForce(new CANNON.Vec3(f.x, f.y, f.z))
  }

  applyImpulse(i: Vec3): void {
    this.body.applyImpulse(new CANNON.Vec3(i.x, i.y, i.z))
  }

  applyTorque(t: Vec3): void {
    this.body.applyTorque(new CANNON.Vec3(t.x, t.y, t.z))
  }

  setGravityScale(scale: number): void {
    this.gravityScale = scale
  }

  setDamping(linear: number, angular: number): void {
    this.body.linearDamping = damping(linear)
    this.body.angularDamping = damping(angular)
  }

  position(): Vec3 {
    const p = this.body.position
    const d = quatRotate(this.rotation(), CAR.comOffset)
    return { x: p.x - d.x, y: p.y - d.y, z: p.z - d.z }
  }

  rotation(): Quat {
    const q = this.body.quaternion
    return { x: q.x, y: q.y, z: q.z, w: q.w }
  }

  linvel(): Vec3 {
    const v = this.body.velocity
    return { x: v.x, y: v.y, z: v.z }
  }

  angvel(): Vec3 {
    const v = this.body.angularVelocity
    return { x: v.x, y: v.y, z: v.z }
  }

  forwardSpeed(): number {
    // Signed along the chassis' forward axis. Cannon's own `currentVehicleSpeedKmHour` is
    // the magnitude of the velocity with a sign bolted on, which reads a sideways slide as
    // forward speed — and this car spends its time sideways on purpose.
    const forward = new CANNON.Vec3(0, 0, 1)
    this.body.quaternion.vmult(forward, forward)
    return this.body.velocity.dot(forward)
  }

  wheel(index: number): WheelState {
    return this.wheelStates[index]
  }

  setLinvel(v: Vec3): void {
    this.body.velocity.set(v.x, v.y, v.z)
  }

  setAngvel(v: Vec3): void {
    this.body.angularVelocity.set(v.x, v.y, v.z)
  }

  setRotation(q: Quat): void {
    this.body.quaternion.set(q.x, q.y, q.z, q.w)
  }

  reset(pos: Vec3, yaw: number): void {
    const q = quatFromEulerDegrees(0, yaw, 0)
    const centre = toCentreOfMass(pos, q)
    this.body.position.set(centre.x, centre.y, centre.z)
    this.body.quaternion.set(q.x, q.y, q.z, q.w)
    this.body.velocity.setZero()
    this.body.angularVelocity.setZero()
    this.body.force.setZero()
    this.body.torque.setZero()
    this.gravityScale = 1
    this.setBrake(0)
    this.setEngineForce(0)
    this.setSteering(0)
  }

  updateVehicle(dt: number): void {
    // Gravity scale, emulated. The world pulls every body down by the same amount, so a
    // car that wants a different share of it asks for the difference as a force.
    if (this.gravityScale !== 1) {
      this.body.applyForce(new CANNON.Vec3(0, (this.gravityScale - 1) * GRAVITY * CAR.mass, 0))
    }
    this.vehicle.updateVehicle(dt)
    for (let i = 0; i < this.wheelStates.length; i++) {
      const info = this.vehicle.wheelInfos[i]
      const state = this.wheelStates[i]
      state.contact = info.isInContact
      state.suspension = clamp01(1 - info.suspensionLength / CAR.suspensionRestLength)
      state.rotation = info.rotation
    }
  }

  dispose(): void {
    this.world.removeBody(this.body)
  }
}

/**
 * Where the body origin goes for a car whose box is centred on `pos`. The interface, like
 * the rest of the game, speaks of the box's centre; the origin of a cannon body is its centre
 * of mass, `comOffset` below that. With the wheels hung from the centre of mass instead, the
 * box rode 0.25 m higher on them than it does anywhere else.
 */
function toCentreOfMass(pos: Vec3, q: Quat): Vec3 {
  const d = quatRotate(q, CAR.comOffset)
  return { x: pos.x + d.x, y: pos.y + d.y, z: pos.z + d.z }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

export class CannonWorld implements PhysicsWorld {
  readonly engineName = 'cannon-es'
  private readonly world: CANNON.World

  constructor(track: Track) {
    this.world = new CANNON.World({ gravity: new CANNON.Vec3(0, GRAVITY, 0) })
    // Sweep and prune: the track is hundreds of static boxes that never move, which is
    // the case the naive broadphase is worst at.
    this.world.broadphase = new CANNON.SAPBroadphase(this.world)
    this.world.defaultContactMaterial.friction = 0.6
    this.world.defaultContactMaterial.restitution = 0.05
    this.buildTrack(track)
  }

  private buildTrack(track: Track): void {
    // Cannon multiplies the two materials' friction for a contact, so the barriers' 0 makes
    // them slippery against anything: a car leaning on one slides along it at speed.
    const add = (pos: Vec3, size: Vec3, rot: [number, number, number], friction: number, group = TRACK_GROUP) => {
      const q = quatFromEulerDegrees(rot[0], rot[1], rot[2])
      const body = new CANNON.Body({
        mass: 0,
        position: new CANNON.Vec3(pos.x, pos.y, pos.z),
        quaternion: new CANNON.Quaternion(q.x, q.y, q.z, q.w),
        shape: new CANNON.Box(new CANNON.Vec3(size.x / 2, size.y / 2, size.z / 2)),
        material: new CANNON.Material({ friction, restitution: 0.05 }),
        collisionFilterGroup: group,
        collisionFilterMask: CAR_GROUP
      })
      this.world.addBody(body)
    }
    for (const s of track.surfaces) add(s.pos, s.size, s.rot, s.friction, s.kind === 'barrier' ? BARRIER_GROUP : TRACK_GROUP)
    for (const o of track.obstacles) add(o.pos, o.size, o.rot, 0.6)
  }

  createVehicle(pos: Vec3, yaw: number): Vehicle {
    return new CannonVehicle(this.world, pos, yaw)
  }

  removeVehicle(v: Vehicle): void {
    ;(v as CannonVehicle).dispose()
  }

  step(): void {
    this.world.step(TICK_DT)
  }

  dispose(): void {
    // Plain JavaScript objects: dropping the reference is enough.
  }
}
