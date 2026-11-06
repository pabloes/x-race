/**
 * The server's side of protocol v4, headless and without a network: a room, a client that
 * simulates its own car as the scene does (`sim-client.ts`), and the messages between them
 * passed by hand, tick by tick, with as much delay and jitter as a test asks for.
 *
 *   npm run test:validation
 *   VERBOSE=1 npm run test:validation
 *
 * What it checks: an honest lap on each circuit comes through with every sample accepted
 * and no envelope fix, and its lap time, interpolated between samples, is within a tick of
 * when the car really crossed the line; every set piece in test:features, reported as
 * samples, breaks no envelope; each cheat in `CHEATS` trips its envelope; three infractions
 * bring the fix and keep the race out of the record book; a stall and a skip forward of
 * five seconds costs exactly those five seconds; a checkpoint reached sooner than
 * the racing line allows does not count; a new room's welcome carries the loop's tick, and
 * no fix is stamped behind the room's clock; and a stall of the server's own process, of a
 * second or three, costs an honest client nothing.
 */

import { CHARGE, TICK_DT, TICK_MS } from '../../shared/constants'
import { quatFromEulerDegrees, quatRotate, type Vec3 } from '../../shared/math'
import { createWorld } from '../../shared/physics'
import { CarFlag, encodeOwnState, InputBit, type ClientMessage, type ServerMessage } from '../../shared/protocol'
import { checkpointsOf, lineOffset, respawnFor, TRACK_IDS, trackById, type TrackId } from '../../shared/tracks'
import { CarSim } from './car-sim'
import { TOLERANCE } from './envelopes'
import { ReportedCar, type Fix, type Infraction } from './reported-car'
import { Room, type Connection } from './room'
import { Rooms } from './rooms'
import { SCENARIOS } from './scenarios'
import { CHEATS, SimClient, type Cheat } from './sim-client'
import { Stats, type RaceRecord } from './stats'

const VERBOSE = process.env.VERBOSE === '1'
let failed = 0
function check(what: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`)
  if (!ok) failed++
}

/** Deterministic jitter, so a failure can be run again. */
function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

type Link<T> = { queue: { due: number; message: T }[]; lastDue: number }

type Race = {
  room: Room
  client: SimClient
  car: ReportedCar
  records: RaceRecord[]
  fixes: Fix[]
  /** Lap events for our car, as the room announced them. */
  laps: { lap: number; lapMs: number }[]
  finishMs: number | null
  ticks: number
  /** Fixes stamped with a tick behind the last snapshot the client had: there should be none. */
  fixesBehind: number
}

/**
 * One room and one client, run until the race is over or `maxSeconds` of racing have gone.
 * `lag` is one way, in ticks; `jitter` is up to that many more per message, kept in order.
 */
function race(
  trackId: TrackId,
  opts: {
    cheat?: Cheat
    lag?: number
    jitter?: number
    maxSeconds?: number
    stopCheatingAfterFix?: boolean
    /**
     * Ticks the client stalls for a few metres before the finish line: no steps, no reports,
     * then a skip forward by as many, as the scene does after a stall.
     */
    stall?: number
    /**
     * Ticks the server's process stalls for, ten seconds into the race: no steps and nothing
     * read meanwhile, then what queued up read all at once and the loop's catch-up, as in
     * index.ts, while the client carries on.
     */
    serverStall?: number
  } = {}
): Race {
  const lag = opts.lag ?? 0
  const jitter = opts.jitter ?? 0
  const random = lcg(42)
  let tick = 10_000
  const room = new Room(trackById(trackId), tick)
  const records: RaceRecord[] = []
  room.onRaceFinished = (record) => records.push(record)
  const delay = <T>(link: Link<T>, message: T) => {
    link.lastDue = Math.max(link.lastDue, tick + lag + Math.floor(random() * (jitter + 1)))
    // A copy, as JSON on the wire would make it: neither side may share the other's objects.
    link.queue.push({ due: link.lastDue, message: JSON.parse(JSON.stringify(message)) })
  }
  const down: Link<ServerMessage> = { queue: [], lastDue: 0 }
  const up: Link<ClientMessage> = { queue: [], lastDue: 0 }
  const connection: Connection = { send: (m) => delay(down, m), close: () => {} }
  const client = new SimClient((m) => delay(up, m), opts.cheat ?? null)
  const player = room.join('tester', connection, tick * TICK_MS)
  if (!player) throw new Error('no seat')
  const out: Race = { room, client, car: player.car, records, fixes: [], laps: [], finishMs: null, ticks: 0, fixesBehind: 0 }
  let snapshotTick = -Infinity
  const line = checkpointsOf(trackById(trackId))
  let stalled = 0
  /** The room's tick, which trails the wall clock's while the loop catches up. */
  let served = tick - 1
  let serverStalled = 0

  let started = false
  let afterEnd = 0
  let raceTicks = 0
  const limit = (opts.maxSeconds ?? 150) * 60
  for (let i = 0; i < limit + 60 * 60; i++, tick++) {
    const nowMs = tick * TICK_MS
    const frozen = opts.serverStall !== undefined && raceTicks >= 1200 && serverStalled < opts.serverStall
    if (frozen) serverStalled++
    while (!frozen && up.queue.length > 0 && up.queue[0].due <= tick) {
      const m = up.queue.shift()!.message
      switch (m.t) {
        case 'in':
          room.onInputs(player.id, m.i)
          break
        case 'st':
          room.onSamples(player.id, m.s)
          break
        case 'respawn':
          room.onRespawnRequest(player.id)
          break
        case 'laps':
          room.onLaps(m.laps)
          break
        case 'start':
          room.onStartRequest(nowMs)
          break
      }
    }
    if (!frozen) {
      // index.ts: at most 8 ticks of catch-up a pass, and past that the backlog is dropped.
      if (tick - served > 8) served = tick - 8
      while (served < tick) room.step(nowMs, ++served, tick)
    }
    while (down.queue.length > 0 && down.queue[0].due <= tick) {
      const m = down.queue.shift()!.message
      client.onMessage(m)
      if (m.t === 'welcome') client.startClock(m.tick + lag)
      if (m.t === 's') snapshotTick = m.tick
      if (m.t === 'fix') {
        out.fixes.push(m)
        if (m.tick < snapshotTick) out.fixesBehind++
      }
      if (m.t === 'ev') {
        for (const e of m.e) {
          if (e.t === 'lap' && e.id === player.id) out.laps.push({ lap: e.lap, lapMs: e.lapMs })
          if (e.t === 'finish' && e.id === player.id) out.finishMs = e.totalMs
          if (VERBOSE && 'id' in e && e.id === player.id) console.log(`      ${tick} ${JSON.stringify(e)}`)
        }
      }
      if (opts.stopCheatingAfterFix && m.t === 'fix' && m.reason === 'envelope') (client as { cheat: Cheat | null }).cheat = null
    }
    // The stall: the last checkpoint of the lap passed and the line a few metres ahead.
    const p = client.stats.pos
    const atLine =
      opts.stall !== undefined &&
      stalled < opts.stall &&
      client.stats.crossings.length === line.length &&
      Math.hypot(p.x - line[0].pos.x, p.z - line[0].pos.z) < 8
    if (atLine || (stalled > 0 && stalled < opts.stall!)) {
      if (++stalled === opts.stall) client.skip(opts.stall)
    } else {
      client.step()
      client.flushInputs()
    }
    // One lap, started as soon as the car is on the grid.
    if (!started && client.stats.fixes.grid > 0 && client.stats.steps > 30) {
      started = true
      const send = (m: ClientMessage) => delay(up, m)
      send({ t: 'laps', laps: 1 })
      send({ t: 'start' })
    }
    // Over, once what the room said at the end has had time to arrive.
    if (records.length > 0 && ++afterEnd > lag + jitter + 2) break
    if (started && client.stats.fixes.grid > 1) raceTicks++
    if (raceTicks > limit) break
    out.ticks++
  }
  return out
}

/**
 * A stall of five seconds a few metres from the finish line, then a skip forward: no
 * infraction, and the lap is the honest one plus the stall, the crossing placed after it.
 */
function stall(reference: Race): void {
  console.log('a client that stalls 5 s before the line and skips forward 300 ticks:')
  const r = race('city', { stall: 300 })
  const lap = r.laps[0]?.lapMs ?? 0
  const honestLap = reference.laps[0]?.lapMs ?? 0
  check('the race finished, every sample accepted', r.finishMs !== null && r.car.totals.rejected === 0, describe(r))
  check(
    'the lap is the honest one plus the stall, within two ticks',
    Math.abs(lap - honestLap - 300 * TICK_MS) <= 2 * TICK_MS,
    `${lap.toFixed(1)} ms against ${honestLap.toFixed(1)} + 5000`
  )
  const timed = lapAgainstCrossing(r)
  check(
    'the crossing is placed after the stall, within a tick of the real one',
    timed !== null && Math.abs(timed.server - timed.real) <= TICK_MS,
    timed ? `server ${timed.server.toFixed(1)} ms, crossed at ${timed.real.toFixed(1)} ms` : 'no lap'
  )
}

/** The server's process stalls mid-race while the client goes on sending: no infraction. */
function serverStall(ticks: number): void {
  console.log(`the server stalls ${(ticks / 60).toFixed(0)} s mid-race (catch-up capped at 8 ticks):`)
  const r = race('city', { serverStall: ticks, lag: 3, jitter: 1 })
  check('the race finished, every sample accepted', r.finishMs !== null && r.car.totals.rejected === 0, describe(r))
  check('no fix stamped behind the room', r.fixesBehind === 0)
}

function describe(r: Race): string {
  const t = r.car.totals
  const broken = Object.entries(r.car.infractions)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}×${n}`)
    .join(' ')
  return (
    `accepted=${t.accepted} rejected=${t.rejected} stale=${t.stale} malformed=${t.malformed} ` +
    `fixes grid=${t.fixes.grid} respawn=${t.fixes.respawn} envelope=${t.fixes.envelope}` +
    (broken ? ` infractions ${broken}` : '')
  )
}

/** The lap the room timed against the client's own crossing of the line, by the bots' point test. */
function lapAgainstCrossing(r: Race): { server: number; real: number } | null {
  const lap = r.laps[0]
  const start = r.car.raceStartMs
  const line = r.client.stats.crossings.filter((c) => c.cp === 0)
  // The first crossing of the line is the start (`cpTotal` 0); the second ends the lap.
  if (!lap || line.length < 2) return null
  return { server: lap.lapMs, real: line[1].ms - start }
}

function honest(trackId: TrackId, lag: number, jitter: number): Race {
  console.log(`honest lap, ${trackId}, ${lag} ticks each way + up to ${jitter} of jitter:`)
  const r = race(trackId, { lag, jitter })
  if (VERBOSE) console.log(`      ${describe(r)}`)
  const t = r.car.totals
  check('the race finished', r.records.length === 1 && r.finishMs !== null, `${r.laps.length} lap(s)`)
  check('every sample judged was accepted', t.accepted > 0 && t.rejected === 0, describe(r))
  check('no envelope fix', t.fixes.envelope === 0 && r.client.stats.fixes.envelope === 0)
  check('no checkpoint (rule 4) or start (rule 7) infraction', r.car.infractions.checkpoint + r.car.infractions.start === 0)
  check('no fix stamped behind the room', r.fixes.length > 0 && r.fixesBehind === 0, `${r.fixes.length} fix(es)`)
  check('the race counts for records', r.records[0]?.participants[0]?.infractions === 0)
  const timed = lapAgainstCrossing(r)
  check(
    'lap time by interpolation within a tick of the real crossing',
    timed !== null && Math.abs(timed.server - timed.real) <= TICK_MS,
    timed ? `server ${timed.server.toFixed(1)} ms, crossed at ${timed.real.toFixed(1)} ms` : 'no lap'
  )
  return r
}

const TRIPS: Record<Cheat, Infraction> = {
  speed: 'speed',
  teleport: 'continuity',
  clock: 'clock',
  charge: 'charge',
  cp: 'checkpoint',
  jumpstart: 'start',
  slowmo: 'clock'
}

function cheating(cheat: Cheat): Race {
  console.log(`CHEAT=${cheat}:`)
  const r = race('city', { cheat, maxSeconds: 40, lag: 3, jitter: 1 })
  if (VERBOSE) console.log(`      ${describe(r)}`)
  check(`trips the ${TRIPS[cheat]} envelope`, r.car.infractions[TRIPS[cheat]] > 0, describe(r))
  check('three infractions bring an envelope fix', r.fixes.some((f) => f.reason === 'envelope'))
  check('the race is marked', r.car.invalid && r.car.infractionCount > 0)
  return r
}

/** A cheat that stops after its first fix finishes the lap; the race counts, the time does not. */
function records(): void {
  console.log('records:')
  const honestRun = race('city')
  const cheat = race('city', { cheat: 'teleport', stopCheatingAfterFix: true })
  check('the cheat finished its race', cheat.records.length === 1, describe(cheat))
  const participant = cheat.records[0]?.participants[0]
  check('its record carries the infractions', (participant?.infractions ?? 0) > 0)
  const stats = new Stats('')
  for (const record of [...honestRun.records, ...cheat.records]) stats.recordRace(record)
  const book = stats.records('city', 'lap', 'all')
  const honestRecord = honestRun.records[0]?.participants[0]
  check(
    'only the honest lap is in the book',
    book.length === 1 && honestRecord !== undefined && book[0].ms === honestRecord.bestLapMs,
    `${book.length} time(s)`
  )
}

/**
 * Samples made by hand on CITY, one a tick, airborne so nothing is asked of the ground: over
 * checkpoint 7, then straight at checkpoint 8 at `speed` m/s while reporting no more than
 * the speed limit. The straight line between those two is the shortest on the circuit for
 * its racing line (0.80 of it), and a sample a tick lets continuity's tenth of a metre add
 * 6 m/s to the limit: the one place the checkpoint rule can be reached without breaking
 * another envelope first.
 */
function early(speed: number): { car: ReportedCar; fixes: Fix[] } {
  const track = trackById('city')
  const cps = checkpointsOf(track)
  const from = 7
  const spawn = respawnFor(track, from)
  const fixes: Fix[] = []
  const car = new ReportedCar(1, 'hand', spawn, track, (fix) => fixes.push(fix))
  let roomTick = 100_000
  car.resetForRace(spawn, roomTick * TICK_MS, roomTick)
  // A race long under way, with checkpoint 6 the last one passed.
  car.startRace(0, roomTick - 100_000)
  car.cp = from - 1
  car.cpTotal = from - 1
  const rot = quatFromEulerDegrees(0, spawn.yaw, 0)
  let tick = roomTick
  let pos: Vec3 = { ...spawn.pos }
  const go = (to: Vec3, mps: number) => {
    // Any speed under the limit may be claimed; claiming the most lets the most through.
    const reported = TOLERANCE.speedLimit - 0.4
    for (;;) {
      const dx = to.x - pos.x
      const dz = to.z - pos.z
      const left = Math.hypot(dx, dz)
      if (left < 0.01) return
      const stride = Math.min(left, mps / 60)
      pos = { x: pos.x + (dx / left) * stride, y: pos.y, z: pos.z + (dz / left) * stride }
      tick++
      const vel = { x: (dx / left) * reported, y: 0, z: (dz / left) * reported }
      const wire = encodeOwnState({ tick, pos, rot, vel, steer: 0, spin: 0, susp: [0, 0, 0, 0], flags: 0, charge: CHARGE.initial })
      car.onInputs([[tick, 0]], tick)
      car.onSamples([wire])
      ++roomTick
      car.step(1 / 60, { tick: roomTick, due: roomTick, stalledTicks: 0, nowMs: roomTick * TICK_MS, racing: true })
    }
  }
  const across = (i: number, metres: number): Vec3 => {
    const yaw = (cps[i].rot[1] * Math.PI) / 180
    return { x: cps[i].pos.x + Math.sin(yaw) * metres, y: spawn.pos.y, z: cps[i].pos.z + Math.cos(yaw) * metres }
  }
  go(across(from, 2), 20)
  go(across(from + 1, 2), speed)
  return { car, fixes }
}

/**
 * Every scenario in test:features, driven as it is there, and reported to a `ReportedCar`
 * the way a client would: a sample every other tick, keys every tick. The set pieces are
 * where a car moves most, turns fastest and earns most battery, so none of them may break an
 * envelope. Until a respawn, which the client would hear about in a fix.
 */
function setPieces(trackId: TrackId): void {
  console.log(`test:features set pieces as reports, ${trackId}:`)
  const track = trackById(trackId)
  const broken: string[] = []
  let samples = 0
  const scenarios = SCENARIOS[trackId](track)
  for (const sc of scenarios) {
    const world = createWorld(track)
    const car = new CarSim(0, sc.name, world.createVehicle(sc.start.pos, sc.start.yaw), sc.start, track)
    car.charge = 1
    const forward = quatRotate(quatFromEulerDegrees(0, sc.start.yaw, 0), { x: 0, y: 0, z: 1 })
    car.vehicle.setLinvel({ x: forward.x * sc.speed, y: 0, z: forward.z * sc.speed })
    if (sc.spin) car.vehicle.setAngvel(sc.spin)
    const fixes: Fix[] = []
    const judge = new ReportedCar(1, sc.name, sc.start, track, (fix) => fixes.push(fix))
    const base = 1000
    judge.gridFix(sc.start, base, 1)
    let tricks = 0
    let lineIndex = 0
    for (let tick = 1; tick <= Math.round(sc.seconds * 60); tick++) {
      // The same keys as test:features gives the car.
      const airborne = ![0, 1, 2, 3].some((i) => car.vehicle.wheel(i).contact)
      let bits = airborne ? sc.bits & ~(InputBit.Throttle | InputBit.Boost) : sc.bits
      if (airborne && sc.boostInAir) bits |= sc.bits & InputBit.Boost
      if (sc.flipOnce && tricks === 0) bits |= InputBit.Flip
      if (sc.thrustOnHint) {
        lineIndex = lineOffset(track, car.vehicle.position(), lineIndex).index
        if (track.centreline[(lineIndex + 1) % track.centreline.length].hint === 'thrust') bits |= InputBit.Thrust
      }
      car.setInput(bits)
      const events = car.update(TICK_DT, ((base + tick) * 1000) / 60, true)
      world.step()
      if (events.some((e) => e.t === 'respawn')) break
      if (events.some((e) => e.t === 'trick')) tricks++
      const t = base + tick
      judge.onInputs([[t, bits]], t)
      if (tick % 2 === 0) {
        const v = car.vehicle
        const c = car.controller
        const state = { tick: t, pos: v.position(), rot: v.rotation(), vel: v.linvel(), steer: c.steer, spin: c.spin, susp: c.suspension(), flags: c.flags(), charge: c.charge }
        judge.onSamples([encodeOwnState(state)])
        samples++
      }
      judge.step(TICK_DT, { tick: t, due: t, stalledTicks: 0, nowMs: t * TICK_MS, racing: false })
    }
    world.dispose()
    if (judge.infractionCount > 0) broken.push(`${sc.name}: ${JSON.stringify(judge.infractions)}`)
  }
  check(`${scenarios.length} scenarios, ${samples} samples, no envelope broken`, broken.length === 0, broken.join('; '))
}

/** A solo room is made on join, before it has stepped: its welcome must carry the loop's tick. */
function welcomeTick(): void {
  console.log('a new room:')
  const rooms = new Rooms()
  let tick = 1_000_000
  for (; tick < 1_000_100; tick++) rooms.step(tick * TICK_MS, tick)
  const got: ServerMessage[] = []
  rooms.join('fresh', { send: (m) => got.push(m), close: () => {} }, tick * TICK_MS)
  for (let i = 0; i < 4; i++, tick++) rooms.step(tick * TICK_MS, tick)
  const welcome = got.find((m) => m.t === 'welcome')
  const snapshot = got.find((m) => m.t === 's')
  const fix = got.find((m) => m.t === 'fix')
  check(
    'welcome.tick within 2 ticks of the first snapshot',
    welcome?.t === 'welcome' && snapshot?.t === 's' && Math.abs(snapshot.tick - welcome.tick) <= 2,
    `welcome ${welcome?.t === 'welcome' ? welcome.tick : '-'}, snapshot ${snapshot?.t === 's' ? snapshot.tick : '-'}`
  )
  check('the join fix is stamped with the room tick', fix?.t === 'fix' && welcome?.t === 'welcome' && fix.tick === welcome.tick)
}

function earlyCheckpoint(): void {
  console.log('a checkpoint sooner than the line allows:')
  const fast = early(52.5)
  check('it does not count', fast.car.cp === 7, `cp=${fast.car.cp}`)
  const broken = fast.car.infractions
  // After the first, the samples are measured from the last accepted one, further back, and
  // are too far from it: continuity, as they should be. Nothing else.
  check(
    'it is a checkpoint infraction, with no speed, clock, charge or start one',
    broken.checkpoint > 0 && broken.speed + broken.clock + broken.charge + broken.start === 0,
    JSON.stringify(broken)
  )
  const fair = early(40)
  check('at 40 m/s the same run counts', fair.car.cp === 8 && fair.car.infractionCount === 0, `cp=${fair.car.cp} ${JSON.stringify(fair.car.infractions)}`)
}

if (!process.env.ONLY) stall(honest('city', 0, 0))
if (!process.env.ONLY) honest('skyline', 0, 0)
honest('city', 6, 3)
honest('skyline', 12, 4)
for (const cheat of process.env.ONLY ? CHEATS.filter((c) => c === process.env.ONLY) : CHEATS) cheating(cheat)
serverStall(60)
serverStall(180)
records()
earlyCheckpoint()
welcomeTick()
for (const id of TRACK_IDS) setPieces(id)

if (failed > 0) {
  console.log(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nvalidation: ok')
