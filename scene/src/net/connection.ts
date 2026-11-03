/**
 * WebSocket link to the physics server.
 *
 * Decentraland's scene runtime only exposes a text WebSocket, so the protocol is JSON.
 * Responsibilities here:
 *  - connect, with backoff, and re-join automatically after a drop
 *  - keep a clock estimate against the server via ping/pong, which is what lets the
 *    snapshot buffer know which server instant to render, and what our own car's tick
 *    clock is held to (see `own-car.ts`, which also decides what goes out on every step)
 *  - hand the welcome and every `fix` to whoever simulates our car
 */

import { NET } from '../../../shared/constants'
import {
  parseServerMessage,
  type ClientMessage,
  type GameEvent,
  type PlayerInfo,
  type RaceMode,
  type ServerMessage,
  type Standing
} from '../../../shared/protocol'
import { isTrackId, trackById, trackFingerprint, type TrackId } from '../../../shared/tracks'
import { clientInfo } from '../platform'
import { SnapshotBuffer } from './snapshot-buffer'

export type ConnectionStatus = 'connecting' | 'connected' | 'offline'

export type Handlers = {
  onEvents(events: GameEvent[]): void
  onPlayers(players: PlayerInfo[]): void
  onStandings(standings: Standing[]): void
  /** Joined (or re-joined): `tick` is the server's tick when it sent the welcome. */
  onWelcome(tick: number): void
  /** The server moved our own car. */
  onFix(fix: Extract<ServerMessage, { t: 'fix' }>): void
}

const RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 8000]

export class Connection {
  readonly buffer = new SnapshotBuffer()
  status: ConnectionStatus = 'connecting'
  /** Our own player id, once the server has accepted the join. */
  playerId = -1
  lastError = ''
  /**
   * Set when the server's circuits are not the ones this build draws. Both sides generate
   * them from `shared/tracks/` and both are deployed on their own, so a server left running
   * from before a change puts the colliders somewhere the client is not drawing them —
   * invisible walls, ramps that are not there. Every circuit carries a hash of its
   * geometry and the welcome lists them all, because the room can switch to any of them:
   * the mismatch is caught on the welcome instead of being debugged from the driver's seat.
   */
  trackMismatch = false

  private socket: WebSocket | null = null
  private clockOffset = 0
  private rtt = 100
  private rttSamples = 0
  private pingId = 1
  private pendingPings = new Map<number, number>()
  private sincePing = 0
  private sinceReconnect = 0
  private attempts = 0

  constructor(private readonly handlers: Handlers) {}

  /** Who the server is told we are. Set before connecting; guests have no address. */
  identity: { name: string; address?: string } = { name: 'driver' }

  /** The server this connection talks to, kept for the reconnect attempts. */
  private url = ''

  connect(url = this.url): void {
    this.url = url
    this.status = 'connecting'
    try {
      const socket = new WebSocket(this.url)
      this.socket = socket
      socket.onopen = () => {
        this.status = 'connected'
        this.attempts = 0
        this.lastError = ''
        // Read at send time, not at construction: the explorer answers what it is a moment
        // after startup, and a re-join after a drop should carry the real answer.
        this.send({ t: 'join', v: NET.protocolVersion, ...this.identity, client: clientInfo() })
        // Ping on the next update, which is the first moment a real timestamp exists.
        // Pinging from here used to pass 0 as the send time, so the first round-trip
        // sample came out as the entire scene uptime; that poisoned the clock offset,
        // every input was stamped minutes into the future, the server rejected the lot
        // and the car never moved.
        this.sincePing = 2000
      }
      socket.onmessage = (event) => this.onMessage(String(event.data))
      socket.onclose = () => {
        if (this.socket === socket) this.goOffline('connection closed')
      }
      socket.onerror = () => {
        if (this.socket === socket) this.goOffline('connection error')
      }
    } catch (err) {
      this.goOffline(`could not open socket: ${err}`)
    }
  }

  private goOffline(reason: string): void {
    this.status = 'offline'
    this.lastError = reason
    this.playerId = -1
    this.socket = null
    this.sinceReconnect = 0
    this.pendingPings.clear()
  }

  /** Sends now if the socket is open; dropped otherwise, as nothing here is worth queueing. */
  send(message: ClientMessage): void {
    const socket = this.socket
    if (!socket || socket.readyState !== 1) return
    socket.send(JSON.stringify(message))
  }

  requestRespawn(): void {
    this.send({ t: 'respawn' })
  }

  setReady(ready: boolean): void {
    this.send({ t: 'ready', ready })
  }

  // --- Lobby menu ---
  startRace(): void {
    this.send({ t: 'start' })
  }

  leaveRace(): void {
    this.send({ t: 'leave-race' })
  }

  /** Watch instead of drive, or ask for a grid slot back. */
  spectate(on: boolean): void {
    this.send({ t: 'spectate', on })
  }

  setMode(mode: RaceMode): void {
    this.send({ t: 'mode', mode })
  }

  setBots(count: number): void {
    this.send({ t: 'bots', count })
  }

  setLaps(laps: number): void {
    this.send({ t: 'laps', laps })
  }

  /** Our circuit for the next race; the count comes back in the snapshot's `votes`. */
  vote(track: TrackId): void {
    this.send({ t: 'vote', track })
  }

  get roundTripMs(): number {
    return this.rtt
  }

  /** True once a pong has measured the link: before that the clock ignores the latency. */
  get clockSynced(): boolean {
    return this.rttSamples > 0
  }

  /** Server clock estimate for right now. */
  serverNow(localNow: number): number {
    return localNow + this.clockOffset
  }

  /**
   * Drives the outgoing side of the link. `localNow` is a monotonically increasing
   * millisecond clock; the scene passes its accumulated frame time.
   */
  update(dt: number, localNow: number): void {
    this.lastLocalNow = localNow
    const ms = dt * 1000
    if (this.status === 'offline') {
      this.sinceReconnect += ms
      const delay = RECONNECT_DELAYS_MS[Math.min(this.attempts, RECONNECT_DELAYS_MS.length - 1)]
      if (this.sinceReconnect >= delay) {
        this.attempts++
        this.connect()
      }
      return
    }

    this.sincePing += ms
    if (this.sincePing >= 2000) {
      this.sincePing = 0
      this.ping(localNow)
    }
  }

  private ping(localNow: number): void {
    const id = this.pingId++
    this.pendingPings.set(id, localNow)
    // The round trip measured so far rides along, for the server's stats page; there is
    // nothing to report before the first pong.
    this.send(
      this.rttSamples > 0
        ? { t: 'ping', id, clientTime: localNow, rtt: Math.round(this.rtt) }
        : { t: 'ping', id, clientTime: localNow }
    )
  }

  private onMessage(raw: string): void {
    const message = parseServerMessage(raw)
    if (!message) return
    switch (message.t) {
      case 'welcome':
        this.playerId = message.id
        this.trackMismatch = false
        for (const track of message.tracks ?? []) {
          const ours = isTrackId(track.id) ? trackFingerprint(trackById(track.id)) : 'missing'
          if (ours === track.fingerprint) continue
          this.trackMismatch = true
          console.error(`[roadster] track mismatch on ${track.id}: server ${track.fingerprint}, scene ${ours}`)
        }
        // An older server sends no list at all, which is a mismatch in itself.
        if (message.tracks === undefined) this.trackMismatch = true
        // Rough estimate; the first pong refines it a frame later. On a re-join the round
        // trip is already known, and leaving it out would put our car's tick clock half a
        // round trip behind the server until the next pong.
        this.clockOffset = message.now + (this.rttSamples > 0 ? this.rtt / 2 : 0) - this.lastLocalNow
        this.buffer.setClock(this.clockOffset, this.rtt)
        this.handlers.onWelcome(message.tick)
        break
      case 'fix':
        this.handlers.onFix(message)
        break
      case 's':
        this.buffer.push(message.tick, message.now, message.cars, message.race, Date.now())
        break
      case 'pong': {
        const sentAt = this.pendingPings.get(message.id)
        this.pendingPings.delete(message.id)
        if (sentAt === undefined) break
        // The pong carries back our own timestamp, so the round trip needs no shared clock.
        const sample = this.lastLocalNow - sentAt
        // A sample this large is not a round trip, it is a bad clock. Drop it rather than
        // letting it drag the offset — and with it our car's tick clock — off the rails.
        if (sample < 0 || sample > 5000) break
        this.rtt = this.rttSamples === 0 ? sample : this.rtt * 0.8 + sample * 0.2
        this.rttSamples++
        this.clockOffset = message.serverNow + this.rtt / 2 - this.lastLocalNow
        this.buffer.setClock(this.clockOffset, this.rtt)
        break
      }
      case 'ev':
        this.handlers.onEvents(message.e)
        break
      case 'players':
        this.handlers.onPlayers(message.players)
        break
      case 'standings':
        this.handlers.onStandings(message.standings)
        break
      case 'error':
        this.lastError = message.message
        break
    }
  }

  /**
   * The scene's monotonic clock, refreshed every frame. Message handlers run outside
   * `update`, so they need somewhere to read "now" from; the runtime gives no wall clock
   * the server can be compared against.
   */
  lastLocalNow = 0
}
