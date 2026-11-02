/**
 * Headless client: joins a running server, simulates its own car and drives it as the scene
 * does since protocol v4, and reports on the netcode rather than on the physics.
 *
 *   npm run bot                  # one bot for 60 s
 *   npm run bot -- 4 90          # four bots for 90 s
 *   npm run bot -- 2 60 city     # two bots that vote for a circuit in the lobby
 *   SERVER=ws://host:8787 npm run bot
 *   START=1 npm run bot -- 4 100 # each bot runs one-lap races back to back
 *   CHEAT=speed npm run bot      # break an envelope on purpose: speed, teleport, clock, charge, cp, jumpstart
 *
 * The car is `SimClient`: the shared controller over its own world, the local tick, `in`
 * and `st`, and every `fix` applied as the scene applies it, so if the server judges an
 * honest client wrongly it shows up here first, as an envelope fix, with no explorer in the
 * loop. The clock starts from the server's, measured with the same ping the scene uses, and
 * is held to it as the scene holds it: the step stretched or squeezed by up to 1 %.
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
/** The scene's drift correction: up to 1 %, past a tick of error, 0.5 % per tick beyond. */
const MAX_DRIFT_CORRECTION = 0.01
const DRIFT_DEADBAND_TICKS = 1
const DRIFT_GAIN = 0.005

class Bot {
  private socket: WebSocket
  private readonly sim: SimClient
  /** serverNow ≈ localNow + clockOffset. */
  private clockOffset = 0
  private rtt = 80
  private pinged = false
  private welcomeTick: number | null = null
  private welcomeAt = 0
  private lastRunAt = 0
  /** Steps owed, fractional. */
  private owed = 0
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

  /**
   * The fixed steps that are due. The clock starts once the round trip is measured, on the
   * welcome's tick plus half of it plus the time since, as the scene starts it.
   */
  private run(): void {
    const now = Date.now()
    if (this.sim.tick === null) {
      if (this.welcomeTick === null || !this.pinged) return
      this.sim.startClock(this.welcomeTick + Math.ceil((this.rtt / 2 + now - this.welcomeAt) / TICK_MS))
      this.lastRunAt = now
      this.owed = 0
      return
    }
    const error = (now + this.clockOffset) / TICK_MS - (this.sim.tick - 1 + this.owed)
    const beyond = Math.sign(error) * Math.max(0, Math.abs(error) - DRIFT_DEADBAND_TICKS)
    const rate = 1 + clamp(beyond * DRIFT_GAIN, -MAX_DRIFT_CORRECTION, MAX_DRIFT_CORRECTION)
    this.owed += ((now - this.lastRunAt) / TICK_MS) * rate
    this.lastRunAt = now
    let steps = Math.floor(this.owed)
    // Past the cap the steps are dropped, not owed: the clock falls behind and the drift
    // correction brings it back, which is what the scene does.
    if (steps > MAX_STEPS_PER_CALLBACK) {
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
        this.welcomeTick = message.tick
        this.welcomeAt = Date.now()
        break
      case 's': {
        const at = Date.now()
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
        // Round trip measured end to end, then the offset between the two clocks.
        const rtt = Date.now() - message.clientTime
        this.rtt = this.pinged ? this.rtt * 0.8 + rtt * 0.2 : rtt
        this.pinged = true
        this.clockOffset = message.serverNow + this.rtt / 2 - Date.now()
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
