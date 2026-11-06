/**
 * Headless client: joins a running server, simulates its own car and drives it as the scene
 * does since protocol v4, and reports on the netcode rather than on the physics.
 *
 *   npm run bot                  # one bot for 60 s
 *   npm run bot -- 4 90          # four bots for 90 s
 *   npm run bot -- 2 60 city     # two bots that vote for a circuit in the lobby
 *   SERVER=ws://host:8787 npm run bot
 *   START=1 npm run bot -- 4 100 # each bot runs one-lap races back to back
 *   CHEAT=speed npm run bot      # break an envelope on purpose: speed, teleport, clock, charge, cp, jumpstart, slowmo
 *
 * The car is `SimClient`: the shared controller over its own world, the local tick, `in`
 * and `st`, and every `fix` applied as the scene applies it, so if the server judges an
 * honest client wrongly it shows up here first, as an envelope fix, with no explorer in the
 * loop. The clock follows the server's as the scene's does: the step stretched or squeezed by
 * up to 1 %, and a skip forward after a stall. What it follows is not the ping's estimate
 * (half the round trip either way) but a lower bound: the newest tick the server has sent,
 * plus the time since it arrived, keeping the best of them. On a loaded machine a round trip
 * of seconds is lopsided, the ping's estimate lands ahead of the server, and a clock that
 * never steps back is then stuck past the server's window (envelope 6).
 */

import WebSocket from 'ws'
import { NET, SNAPSHOT_MS, SNAPSHOT_RATE, TICK_MS } from '../../shared/constants'
import { clamp } from '../../shared/math'
import { parseServerMessage } from '../../shared/protocol'
import { isTrackId, TRACK_IDS, type TrackId } from '../../shared/tracks'
import { CHEATS, SimClient, type Cheat } from './sim-client'

const URL = process.env.SERVER ?? `ws://localhost:${NET.defaultPort}`
const CHEAT = process.env.CHEAT as Cheat | undefined
if (CHEAT !== undefined && !CHEATS.includes(CHEAT)) throw new Error(`unknown CHEAT '${CHEAT}'; known: ${CHEATS.join(', ')}`)
/** Most fixed steps one timer callback may run, so a stall cannot snowball. */
const MAX_STEPS_PER_CALLBACK = 8
/** The scene's jump: this far behind the server's clock, the tick skips forward to it. */
const JUMP_BEHIND_TICKS = 30
/** The scene's drift correction: up to 1 %, past a tick of error, 0.5 % per tick beyond. */
const MAX_DRIFT_CORRECTION = 0.01
const DRIFT_DEADBAND_TICKS = 1
const DRIFT_GAIN = 0.005

class Bot {
  private socket: WebSocket
  private readonly sim: SimClient
  /**
   * The server's tick is at least `(localNow + tickOffset) / TICK_MS`: the most of
   * `tick * TICK_MS - receivedAt` over every message that carried one.
   */
  private tickOffset = -Infinity
  private rtt = 80
  private pinged = false
  private lastRunAt = 0
  /** Steps owed, fractional, and the rate they are owed at (the drift correction). */
  private owed = 0
  private rate = 1
  private stepTimer?: NodeJS.Timeout
  private pingTimer?: NodeJS.Timeout
  private pingId = 1

  readonly stats = {
    snapshots: 0,
    events: 0,
    gaps: [] as number[],
    ackLag: [] as number[],
    rtt: [] as number[],
    lastSnapshotAt: 0,
    joined: false,
    error: '',
    phase: '',
    finishes: 0,
    lapTimes: [] as number[]
  }

  constructor(
    readonly name: string,
    url: string,
    /** Circuit to vote for while the room is in the lobby, if any. */
    private readonly vote?: TrackId
  ) {
    this.sim = new SimClient((m) => this.send(m), CHEAT ?? null)
    this.socket = new WebSocket(url)
    this.socket.on('open', () => {
      this.send({ t: 'join', v: NET.protocolVersion, name })
      this.stepTimer = setInterval(() => this.run(), 4)
      this.pingTimer = setInterval(() => this.ping(), 2000)
      this.ping()
    })
    this.socket.on('message', (data) => this.onMessage(data.toString()))
    this.socket.on('error', (err) => {
      this.stats.error = err.message
    })
  }

  private send(message: unknown): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
  }

  /** The fixed steps that are due, from the welcome on. */
  private run(): void {
    const now = Date.now()
    if (this.sim.tick === null) {
      if (!Number.isFinite(this.tickOffset)) return
      this.sim.startClock(Math.ceil((now + this.tickOffset) / TICK_MS))
      this.lastRunAt = now
      this.owed = 0
      return
    }
    // The time since the last call is owed first, and only then measured against the server:
    // a stall's worth of steps is already owed, and jumping for it as well moved the clock on
    // twice over and left it a stall ahead of the server, where it can never step back from.
    this.owed += ((now - this.lastRunAt) / TICK_MS) * this.rate
    this.lastRunAt = now
    let error = (now + this.tickOffset) / TICK_MS - (this.sim.tick - 1 + this.owed)
    // Far behind (a slow machine): skip forward to the server's tick, as the scene does. A
    // slow-motion cheat would not.
    if (error > JUMP_BEHIND_TICKS && this.sim.cheat !== 'slowmo') {
      this.sim.skip(Math.floor(error))
      error -= Math.floor(error)
    }
    const beyond = Math.sign(error) * Math.max(0, Math.abs(error) - DRIFT_DEADBAND_TICKS)
    this.rate = 1 + clamp(beyond * DRIFT_GAIN, -MAX_DRIFT_CORRECTION, MAX_DRIFT_CORRECTION)
    let steps = Math.floor(this.owed)
    // Past the cap the steps are skipped, not simulated: the tick moves on and the car stays
    // where it was, which is what the scene does.
    if (steps > MAX_STEPS_PER_CALLBACK) {
      this.sim.skip(steps - MAX_STEPS_PER_CALLBACK)
      this.owed -= steps - MAX_STEPS_PER_CALLBACK
      steps = MAX_STEPS_PER_CALLBACK
    }
    this.owed -= steps
    for (let i = 0; i < steps; i++) this.sim.step()
    this.sim.flushInputs()
  }

  private onMessage(raw: string): void {
    const message = parseServerMessage(raw)
    if (!message) return
    this.sim.onMessage(message)
    switch (message.t) {
      case 'welcome':
        this.stats.joined = true
        this.tickOffset = Math.max(this.tickOffset, message.tick * TICK_MS - Date.now())
        break
      case 's': {
        const at = Date.now()
        this.tickOffset = Math.max(this.tickOffset, message.tick * TICK_MS - at)
        if (this.stats.lastSnapshotAt > 0) this.stats.gaps.push(at - this.stats.lastSnapshotAt)
        this.stats.lastSnapshotAt = at
        this.stats.snapshots++
        this.stats.ackLag.push(message.tick - message.ack)
        this.stats.phase = message.race.phase
        if (message.race.phase === 'lobby') {
          this.send({ t: 'ready', ready: true })
          if (this.vote) this.send({ t: 'vote', track: this.vote })
          // Each bot sits in a solo room of its own, and a solo room waits for a start
          // request: without one the run only measures the lobby. START=1 runs one-lap
          // races back to back, which is what puts a race (and its pings) on /stats.
          if (process.env.START === '1') {
            this.send({ t: 'laps', laps: 1 })
            this.send({ t: 'start' })
          }
        }
        break
      }
      case 'ev':
        this.stats.events += message.e.length
        for (const e of message.e) {
          if (process.env.LOG_EVENTS === '1') console.log(`  [${this.name}] ${JSON.stringify(e)}`)
          if (e.t === 'finish' && e.id === this.sim.id) this.stats.finishes++
          if (e.t === 'lap' && e.id === this.sim.id) this.stats.lapTimes.push(e.lapMs)
        }
        break
      case 'fix':
        if (process.env.LOG_EVENTS === '1') console.log(`  [${this.name}] fix ${message.reason} at tick ${message.tick}`)
        break
      case 'pong': {
        // Round trip measured end to end, for the stats and the ping's `rtt`.
        const rtt = Date.now() - message.clientTime
        this.rtt = this.pinged ? this.rtt * 0.8 + rtt * 0.2 : rtt
        this.pinged = true
        this.stats.rtt.push(rtt)
        break
      }
      case 'error':
        this.stats.error = message.message
        break
    }
  }

  /** Like the scene: the round trip measured so far rides on the probe, once there is one. */
  private ping(): void {
    const id = this.pingId++
    const clientTime = Date.now()
    this.send(
      this.stats.rtt.length > 0 ? { t: 'ping', id, clientTime, rtt: Math.round(this.rtt) } : { t: 'ping', id, clientTime }
    )
  }

  get car(): SimClient['stats'] {
    return this.sim.stats
  }

  close(): void {
    if (this.stepTimer) clearInterval(this.stepTimer)
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.socket.close()
  }
}

function summarise(values: number[]): string {
  if (values.length === 0) return 'n/a'
  const sorted = [...values].sort((a, b) => a - b)
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  return `mean=${mean.toFixed(1)} p50=${sorted[Math.floor(sorted.length / 2)]} max=${sorted[sorted.length - 1]}`
}

async function main(): Promise<void> {
  const count = Number(process.argv[2] ?? 1)
  const seconds = Number(process.argv[3] ?? 60)
  const vote = process.argv[4]
  if (vote !== undefined && !isTrackId(vote)) throw new Error(`unknown track '${vote}'; known: ${TRACK_IDS.join(', ')}`)
  console.log(`connecting ${count} bot(s) to ${URL} for ${seconds}s${CHEAT ? `, CHEAT=${CHEAT}` : ''}`)

  const bots = Array.from({ length: count }, (_, i) => new Bot(`bot${i + 1}`, URL, vote))
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000))

  console.log('')
  for (const bot of bots) {
    const s = bot.stats
    const c = bot.car
    const expected = Math.round(seconds * SNAPSHOT_RATE)
    console.log(`--- ${bot.name} ---`)
    if (s.error) console.log(`  error         ${s.error}`)
    console.log(`  joined        ${s.joined}`)
    console.log(`  snapshots     ${s.snapshots} (expected ~${expected})`)
    console.log(`  snapshot gap  ${summarise(s.gaps)} ms (target ${SNAPSHOT_MS.toFixed(0)})`)
    console.log(`  rtt           ${summarise(s.rtt)} ms`)
    console.log(`  ack lag       ${summarise(s.ackLag)} ticks (room tick minus last accepted sample)`)
    console.log(`  events        ${s.events}`)
    console.log(`  own car       ${c.steps} steps, ${c.states} states sent`)
    console.log(`  fixes         grid=${c.fixes.grid} respawn=${c.fixes.respawn} envelope=${c.fixes.envelope}`)
    console.log(`  races         finished=${s.finishes} laps=${s.lapTimes.map((ms) => (ms / 1000).toFixed(2) + 's').join(', ') || 'none'}`)
    console.log(`  progress      lap=${c.lap} cp=${c.cp} rank=${c.rank} score=${c.score} charge=${(c.charge * 100).toFixed(0)}%`)
    console.log(`  phase         ${s.phase}  pos=${c.pos.x.toFixed(1)},${c.pos.y.toFixed(1)},${c.pos.z.toFixed(1)} speed=${c.speed.toFixed(1)} flags=${c.flags}`)
    bot.close()
  }
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
