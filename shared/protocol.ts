/**
 * Wire protocol.
 *
 * Decentraland's scene runtime only exposes `WebSocket.send(data: string)`, so there is
 * no binary frame available and everything here is JSON. To keep the hot path small,
 * car state travels as a fixed-layout number array (see `encodeCar` / `decodeCar`) and
 * floats are rounded before serialising; everything else uses readable objects.
 */

import type { Quat, Vec3 } from './math'
import type { TrackId } from './tracks/types'

// --- Input ------------------------------------------------------------------

/** Bit flags for a single tick of input. Decentraland only gives digital keys. */
export const enum InputBit {
  Throttle = 1 << 0,
  Brake = 1 << 1,
  Left = 1 << 2,
  Right = 1 << 3,
  Handbrake = 1 << 4,
  /** Speed boost, armed by double-tapping the throttle. */
  Boost = 1 << 5,
  /** Requests the assisted flip / barrel roll while airborne. */
  Flip = 1 << 6,
  /** Cold-gas thrusters: lifts the car straight up. */
  Thrust = 1 << 7
}

/** One input sample: the tick it was produced for, and the keys held at that moment. */
export type Input = { tick: number; bits: number }

/** `[tick, bits]` — the compact form sent over the wire. */
export type WireInput = [number, number]

export function encodeInput(i: Input): WireInput {
  return [i.tick, i.bits]
}

export function decodeInput(w: WireInput): Input {
  return { tick: w[0], bits: w[1] }
}

export function hasBit(bits: number, bit: InputBit): boolean {
  return (bits & bit) !== 0
}

/** Steering axis derived from the left/right bits. */
export function steerAxis(bits: number): number {
  return (hasBit(bits, InputBit.Right) ? 1 : 0) - (hasBit(bits, InputBit.Left) ? 1 : 0)
}

// --- Car state --------------------------------------------------------------

export const enum CarFlag {
  Grounded = 1 << 0,
  Boosting = 1 << 1,
  /** Gravity is inverted for this car (ceiling run). */
  Inverted = 1 << 2,
  /** A scripted trick rotation is in progress. */
  Tricking = 1 << 3,
  Handbraking = 1 << 4,
  Respawning = 1 << 5,
  Finished = 1 << 6,
  /** The car is airborne and accumulating rotation for a trick score. */
  Airborne = 1 << 7,
  /** Thrusters firing. */
  Thrusting = 1 << 8
}

export type CarState = {
  /** Stable per-connection id, also used as the key for the client's entity pool. */
  id: number
  pos: Vec3
  rot: Quat
  /** Linear velocity, used by the client to extrapolate when snapshots are late. */
  vel: Vec3
  /** Front wheel steering angle in radians, for visual wheel turn. */
  steer: number
  /** Wheel spin angle in radians, shared by all four wheels. */
  spin: number
  /** Suspension compression per wheel, 0 = extended, 1 = fully compressed. FL FR RL RR. */
  susp: [number, number, number, number]
  flags: number
  /** Battery / boost bar, 0..1. */
  charge: number
  lap: number
  /** Index of the last checkpoint passed. */
  cp: number
  /** 1-based race position. */
  rank: number
  /** Accumulated trick score this race. */
  score: number
}

/**
 * Fixed layout:
 * 0 id | 1-3 pos | 4-7 rot | 8-10 vel | 11 steer | 12 spin | 13-16 susp
 * 17 flags | 18 charge | 19 lap | 20 cp | 21 rank | 22 score
 */
export type WireCar = number[]
export const WIRE_CAR_LENGTH = 23

const P2 = 100
const P3 = 1000

function r(v: number, p: number): number {
  return Math.round(v * p) / p
}

export function encodeCar(c: CarState): WireCar {
  return [
    c.id,
    r(c.pos.x, P2),
    r(c.pos.y, P2),
    r(c.pos.z, P2),
    r(c.rot.x, P3),
    r(c.rot.y, P3),
    r(c.rot.z, P3),
    r(c.rot.w, P3),
    r(c.vel.x, P2),
    r(c.vel.y, P2),
    r(c.vel.z, P2),
    r(c.steer, P2),
    r(c.spin, P2),
    r(c.susp[0], P2),
    r(c.susp[1], P2),
    r(c.susp[2], P2),
    r(c.susp[3], P2),
    c.flags,
    r(c.charge, P3),
    c.lap,
    c.cp,
    c.rank,
    c.score
  ]
}

export function decodeCar(w: WireCar): CarState {
  return {
    id: w[0],
    pos: { x: w[1], y: w[2], z: w[3] },
    rot: { x: w[4], y: w[5], z: w[6], w: w[7] },
    vel: { x: w[8], y: w[9], z: w[10] },
    steer: w[11],
    spin: w[12],
    susp: [w[13], w[14], w[15], w[16]],
    flags: w[17],
    charge: w[18],
    lap: w[19],
    cp: w[20],
    rank: w[21],
    score: w[22]
  }
}

// --- Own car state (protocol v4) ---------------------------------------------

/**
 * The car-owned half of `CarState`, as the client that simulates its own car reports it:
 * one sample per local tick. The server fills in the race half (lap, cp, rank, score,
 * `Respawning` and `Finished`), validates the rest against its envelopes and corrects
 * with a `fix` when it cannot accept it. See docs/contracts/protocol.md, revision v4.
 */
export type OwnState = {
  /** The client's local simulation tick this is the state at. */
  tick: number
  pos: Vec3
  rot: Quat
  vel: Vec3
  steer: number
  spin: number
  susp: [number, number, number, number]
  /** Physical flags only, see `OWN_FLAGS`; anything else is dropped by the server. */
  flags: number
  charge: number
}

/**
 * Fixed layout, `WireCar` with the race half dropped and the tick in place of the id:
 * 0 tick | 1-3 pos | 4-7 rot | 8-10 vel | 11 steer | 12 spin | 13-16 susp | 17 flags | 18 charge
 */
export type WireOwnState = number[]
export const WIRE_OWN_STATE_LENGTH = 19

/** The flags a client decides for its own car. `Respawning` and `Finished` are the server's. */
export const OWN_FLAGS =
  CarFlag.Grounded |
  CarFlag.Boosting |
  CarFlag.Inverted |
  CarFlag.Tricking |
  CarFlag.Handbraking |
  CarFlag.Airborne |
  CarFlag.Thrusting

export function encodeOwnState(s: OwnState): WireOwnState {
  return [
    s.tick,
    r(s.pos.x, P2),
    r(s.pos.y, P2),
    r(s.pos.z, P2),
    r(s.rot.x, P3),
    r(s.rot.y, P3),
    r(s.rot.z, P3),
    r(s.rot.w, P3),
    r(s.vel.x, P2),
    r(s.vel.y, P2),
    r(s.vel.z, P2),
    r(s.steer, P2),
    r(s.spin, P2),
    r(s.susp[0], P2),
    r(s.susp[1], P2),
    r(s.susp[2], P2),
    r(s.susp[3], P2),
    s.flags & OWN_FLAGS,
    r(s.charge, P3)
  ]
}

export function decodeOwnState(w: WireOwnState): OwnState {
  return {
    tick: w[0],
    pos: { x: w[1], y: w[2], z: w[3] },
    rot: { x: w[4], y: w[5], z: w[6], w: w[7] },
    vel: { x: w[8], y: w[9], z: w[10] },
    steer: w[11],
    spin: w[12],
    susp: [w[13], w[14], w[15], w[16]],
    flags: w[17] & OWN_FLAGS,
    charge: w[18]
  }
}

/**
 * Why the server moved a client's own car: onto the grid at countdown, back onto the track
 * after a respawn (asked for or forced), or to the last accepted state after its reports
 * broke an envelope.
 */
export type FixReason = 'grid' | 'respawn' | 'envelope'

// --- Race state -------------------------------------------------------------

export type RacePhase = 'lobby' | 'countdown' | 'racing' | 'finished'

/** Votes per circuit; circuits nobody voted for are absent. */
export type VoteCount = Partial<Record<TrackId, number>>

export type RaceState = {
  phase: RacePhase
  /** Milliseconds until the phase changes (countdown, podium timer, lobby wait). */
  phaseMs: number
  /** Elapsed race time in ms; 0 before the start. */
  timeMs: number
  laps: number
  /** Room settings, so the menu always shows what the server actually has. */
  mode: RaceMode
  bots: number
  /** True while the join window is open and START is not available yet. */
  joining: boolean
  /** The circuit the room is on. */
  track: TrackId
  /** The lobby's vote so far; empty outside the lobby. */
  votes: VoteCount
}

export type Standing = {
  id: number
  name: string
  lap: number
  rank: number
  /** Total race time in ms once finished, otherwise 0. */
  totalMs: number
  bestLapMs: number
  score: number
  finished: boolean
}

export type PlayerInfo = { id: number; name: string; ready: boolean; bot: boolean; spectator: boolean }

// --- Events -----------------------------------------------------------------

export type GameEvent =
  | { t: 'join'; id: number; name: string }
  | { t: 'leave'; id: number }
  | { t: 'countdown'; ms: number }
  | { t: 'go' }
  | { t: 'lap'; id: number; lap: number; lapMs: number; best: boolean }
  | { t: 'cp'; id: number; cp: number }
  | { t: 'trick'; id: number; name: string; points: number }
  | { t: 'invert'; id: number; entered: boolean }
  | { t: 'pad'; id: number }
  | { t: 'respawn'; id: number }
  | { t: 'finish'; id: number; rank: number; totalMs: number }
  | { t: 'race-end'; standings: Standing[] }
  /** The vote was counted at START: the circuit this race is on, and whether a draw decided it. */
  | { t: 'track'; track: TrackId; votes: VoteCount; tie: boolean }

// --- Messages ---------------------------------------------------------------

/** What the lobby menu can ask the server to do. */
export type RaceMode = 'solo' | 'multiplayer'

/**
 * What the player is playing on, for the stats page (v4.1). `platform` is what the
 * explorer answers to `getExplorerInformation` ("desktop", "web", "mobile", "vr"); `os` is
 * read off its agent string. Informational only: a join without it is as good as any.
 */
export type ClientInfo = {
  platform: 'desktop' | 'web' | 'mobile' | 'vr' | 'unknown'
  os?: 'ios' | 'android' | 'windows' | 'mac' | 'linux' | 'unknown'
  /** The explorer's agent string, cut to 120 characters by the sender. */
  agent?: string
}

export type ClientMessage =
  /**
   * `address` is the signed-in wallet when there is one. Guests have none, and the
   * server treats them as such rather than inventing an identity for them.
   */
  | { t: 'join'; v: number; name: string; address?: string; client?: ClientInfo }
  | { t: 'in'; i: WireInput[] }
  /**
   * The client's own car as it simulated it (v4): the latest sample and the one before,
   * so one lost message leaves no hole. The server ignores ticks at or before the last one
   * it accepted, checks the rest against its envelopes and answers what it cannot accept
   * with a `fix`. `in` keeps flowing alongside: the server needs the keys for its charge
   * ledger, and a sample must be consistent with them.
   */
  | { t: 'st'; s: WireOwnState[] }
  | { t: 'ready'; ready: boolean }
  | { t: 'respawn' }
  /** Start the countdown now instead of waiting for the lobby timer. */
  | { t: 'start' }
  /** Step out of the current race. The race carries on without you. */
  | { t: 'leave-race' }
  /** Watch instead of drive, or ask for a grid slot back. */
  | { t: 'spectate'; on: boolean }
  /** Solo locks the room to this player plus bots; multiplayer opens it up. */
  | { t: 'mode'; mode: RaceMode }
  /** Number of bots the room should field, 0..7. */
  | { t: 'bots'; count: number }
  | { t: 'laps'; laps: number }
  /** This player's choice of circuit for the next race; replaces their previous one. */
  | { t: 'vote'; track: TrackId }
  /**
   * Clock sync probe. The server echoes it back as `pong` with its own clock attached.
   * `rtt` is the round trip the client has measured so far, in ms, so the server can put a
   * player's latency on the stats page without measuring it a second time; absent until
   * the first pong.
   */
  | { t: 'ping'; id: number; clientTime: number; rtt?: number }

export type ServerMessage =
  | {
      t: 'welcome'
      id: number
      /**
       * Server loop tick at the moment the welcome was sent. It is the one tick every room
       * counts in, never a per-room counter: a freshly built room has not stepped yet, and
       * sending its own 0 here left v4 clients a million ticks behind until the first `fix`.
       */
      tick: number
      /** Server clock in ms, the reference for all snapshot timestamps. */
      now: number
      /** Full id, fingerprint included, of the circuit the room is on right now. */
      trackId: string
      /** Every circuit the server can switch to, for the client to check against its own. */
      tracks: { id: TrackId; fingerprint: string }[]
      tickRate: number
      snapshotRate: number
      players: PlayerInfo[]
    }
  | {
      t: 's'
      tick: number
      now: number
      cars: WireCar[]
      race: RaceState
      /**
       * Tick of the last own-state sample (`st`) the server accepted from this client; until
       * it has sent one, the highest input tick consumed. For RTT/lag display.
       */
      ack: number
    }
  /**
   * Moves the client's own car (v4). The client resets its vehicle to this position and
   * orientation, sets this velocity and charge, drops the samples it had not sent and
   * reports again from `tick`, which is the local tick the state is valid at. `tick` is
   * the server's current tick when the fix is sent, even when the state is an older
   * accepted sample (`envelope`): the client re-seats its clock on it, so stamping the
   * sample's own tick would set that clock back by the sample's age.
   */
  | { t: 'fix'; tick: number; pos: Vec3; rot: Quat; vel: Vec3; charge: number; reason: FixReason }
  | { t: 'ev'; e: GameEvent[] }
  | { t: 'players'; players: PlayerInfo[] }
  | { t: 'standings'; standings: Standing[] }
  /**
   * Reply to the client's `ping`, carrying both the client's original timestamp and the
   * server clock, which is all the client needs to derive the round trip and the offset
   * between the two clocks without either side trusting the other's wall clock.
   */
  | { t: 'pong'; id: number; clientTime: number; serverNow: number }
  | { t: 'error'; message: string }

export function parseClientMessage(raw: string): ClientMessage | null {
  try {
    const m = JSON.parse(raw)
    return m && typeof m.t === 'string' ? (m as ClientMessage) : null
  } catch {
    return null
  }
}

export function parseServerMessage(raw: string): ServerMessage | null {
  try {
    const m = JSON.parse(raw)
    return m && typeof m.t === 'string' ? (m as ServerMessage) : null
  } catch {
    return null
  }
}

export function formatTime(ms: number): string {
  if (ms <= 0) return '0:00.00'
  const total = Math.floor(ms)
  const m = Math.floor(total / 60000)
  const s = Math.floor((total % 60000) / 1000)
  const cs = Math.floor((total % 1000) / 10)
  return `${m}:${s < 10 ? '0' : ''}${s}.${cs < 10 ? '0' : ''}${cs}`
}
