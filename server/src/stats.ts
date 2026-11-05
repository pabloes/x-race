/**
 * What the server remembers about who played and what happened.
 *
 * Two things, and they are deliberately small: a roll of unique visitors, and the last
 * few hundred races with who was in them. It is a record of a game being played, not an
 * analytics product, and everything here is answered from memory in a few microseconds so
 * it can never slow a tick down.
 *
 * **It only survives a restart if it has somewhere to live.** Rooms are in memory, and so
 * is this; a redeploy starts the book again. If `STATS_FILE` is set the roll is written
 * there whenever it changes and read back on boot, which is what makes it survive — and
 * on CapRover that path has to be inside a persistent directory, or the file goes with
 * the container the next time the app is deployed.
 *
 * A visitor is one wallet. Guests have none, so they are counted together as a single
 * line rather than given invented identities: better an honest "and some guests" than a
 * number that looks precise and is not.
 *
 * **Records** live beside the race log rather than in it: the log keeps 300 races, which on
 * a busy day is not even a week, so a best lap of the year cannot be read back from it. The
 * record book keeps, per circuit and metric (best lap, best race over 1, 3, 5... laps), the
 * ten best drivers of every UTC day for a year, plus the ten best of all time. Any range of
 * days is then answered exactly: whoever is in a range's top ten was in their own day's.
 * A circuit is whatever id its races carry: the ones built in the editor are ids this build
 * has never heard of, there will be hundreds, and the book keeps them as they come. Beside
 * the times it counts the races finished on each circuit, per day for the same year and for
 * all time, which is what orders the page's circuit list.
 *
 * **The day roll** is the same idea for the activity chart: one line per UTC day with how
 * many distinct visitors came, how many times anyone joined and how many races finished.
 * Kept for good, because a line a day costs nothing and it is what lets "all time" mean
 * more than the 300 races the log still has.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import type { ClientInfo } from '../../shared/protocol'

type Platform = ClientInfo['platform']
type System = NonNullable<ClientInfo['os']>

const PLATFORMS: readonly Platform[] = ['desktop', 'web', 'mobile', 'vr', 'unknown']
const SYSTEMS: readonly System[] = ['ios', 'android', 'windows', 'mac', 'linux', 'unknown']
/** Of the agent string, per the contract; a client that sends more is cut here too. */
const AGENT_MAX = 120

/**
 * The join's `client` field made safe to keep: it is whatever the scene said, so only the
 * values the contract lists stay and anything else reads `unknown`. Missing is fine (a
 * client from before v4.1), as is garbage.
 */
export function clientInfoOf(raw: unknown): ClientInfo {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const platform = PLATFORMS.find((p) => p === c.platform) ?? 'unknown'
  const os = SYSTEMS.find((s) => s === c.os) ?? 'unknown'
  return typeof c.agent === 'string' ? { platform, os, agent: c.agent.slice(0, AGENT_MAX) } : { platform, os }
}

export type Participant = {
  name: string
  address?: string
  rank: number
  laps: number
  bestLapMs: number
  /** Start to finish line, 0 if the car did not finish (and in races logged before it existed). */
  totalMs?: number
  score: number
  finished: boolean
  bot: boolean
  /**
   * The round trip the player's client reported during the race, in ms: the typical value
   * (median) and the bad moments (95th percentile). Missing for bots and in races logged
   * before it was recorded.
   */
  rtt?: { median: number; p95: number; samples: number }
  /**
   * Reports the server could not accept during the race (protocol v4: the client simulates
   * its own car and the server checks it). Any at all keeps the race out of the record book;
   * the race still counts for the room. Missing for bots and in races logged before v4.
   */
  infractions?: number
}

export type RaceRecord = {
  startedAt: number
  endedAt: number
  mode: string
  /**
   * The circuit's id: one of the built-in ones or an editor circuit's, which this build may
   * not know. Missing in races logged before there was more than one circuit: those were CITY.
   */
  track?: string
  laps: number
  participants: Participant[]
}

/** `lap`, or `race-<laps>` for a whole race of that many laps. */
export type Metric = string

/** One time in the record book: who, how fast, when and in which kind of room. */
export type Mark = {
  track: string
  metric: Metric
  ms: number
  name: string
  address?: string
  at: number
  mode: string
}

export type Range = 'today' | 'week' | 'month' | 'year' | 'all'

/** Days back from today (inclusive) each range covers, in UTC days. */
const RANGE_DAYS: Record<Exclude<Range, 'all'>, number> = { today: 1, week: 7, month: 30, year: 365 }

/** Places kept per circuit, metric and day, and for all time. */
const TOP = 10
/** Days of daily lists kept: a year, plus the day the oldest one in the year's range starts. */
const KEEP_DAYS = 366
const DAY_MS = 86_400_000
const dayOf = (ms: number): number => Math.floor(ms / DAY_MS)
/** The UTC date as `YYYY-MM-DD`: the day roll's key, readable in the file as it is. */
const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
/** Guests have no wallet, so a guest is their name; the two can never collide. */
const driverOf = (m: Mark): string => (m.address ? m.address.toLowerCase() : `guest:${m.name}`)
const trackOf = (record: RaceRecord): string => record.track || 'city'

/**
 * `list` with `mark` in it, if it earns a place: each driver once, at their best, fastest
 * first, at most `TOP` long. Returns whether anything changed.
 */
function place(list: Mark[], mark: Mark): boolean {
  const driver = driverOf(mark)
  const mine = list.findIndex((m) => driverOf(m) === driver)
  if (mine !== -1) {
    if (list[mine].ms <= mark.ms) return false
    list.splice(mine, 1)
  } else if (list.length >= TOP && list[list.length - 1].ms <= mark.ms) {
    return false
  }
  list.push(mark)
  list.sort((a, b) => a.ms - b.ms || a.at - b.at)
  list.length = Math.min(list.length, TOP)
  return true
}

type Visitor = {
  name: string
  address?: string
  firstSeenAt: number
  lastSeenAt: number
  visits: number
  races: number
  /** The explorer of the last join (v4.1); `unknown` for a visitor not seen since then. */
  platform: Platform
  os: System
  /** The agent string of the last join, for telling what an `unknown` actually was. */
  agent?: string
  /** Joins by platform: someone who plays from a phone and a desktop shows in both. */
  platforms: Record<string, number>
}

/** One UTC day of the roll behind the activity chart. */
export type Day = {
  /** `YYYY-MM-DD`, UTC. */
  date: string
  /** Distinct wallets that joined, with every guest together as one more. */
  visitors: number
  joins: number
  /** Races that reached the book. */
  races: number
}

/** The roll summed into one bar group: `date` is a day (`YYYY-MM-DD`) or a month (`YYYY-MM`). */
export type Bucket = { date: string; visitors: number; joins: number; races: number }

/** Races kept in the log. Old ones fall off the end rather than growing without limit. */
const MAX_RACES = 300

export class Stats {
  private readonly visitors = new Map<string, Visitor>()
  private readonly races: RaceRecord[] = []
  /** Record book, keyed `track|metric|day` (day lists) and `track|metric` (all time). */
  private readonly daily = new Map<string, Mark[]>()
  private readonly allTime = new Map<string, Mark[]>()
  /**
   * Races finished per circuit: by UTC day for as long as the day lists are kept, and for
   * all time. Maps and not objects, because the keys are ids that come from outside.
   */
  private readonly raced = new Map<number, Map<string, number>>()
  private readonly racedEver = new Map<string, number>()
  private guestVisits = 0
  /** Guest joins by platform: guests are one visitor, so their count is one, mixed. */
  private guestPlatforms: Record<string, number> = {}
  /** The day roll, keyed by date. */
  private readonly days = new Map<string, Day>()
  /**
   * Who has been counted in a day's `visitors`, by date. Memory only: the file keeps the
   * count, and on boot today's set is rebuilt from the wallets last seen today.
   */
  private readonly seenOn = new Map<string, Set<string>>()
  readonly startedAt = Date.now()

  constructor(private readonly file = process.env.STATS_FILE) {
    this.load()
    // Write once at boot, so a path that cannot be written says so in the startup log
    // instead of at the first visitor, hours later, in one line nobody is watching for.
    if (this.file) this.save()
  }

  /**
   * Someone opened the scene. Called once per connection that gets as far as joining, with
   * the `client` of the join already validated (`clientInfoOf`).
   */
  sawVisitor(name: string, address?: string, client: ClientInfo = { platform: 'unknown' }, now = Date.now()): void {
    const platform = client.platform
    this.countJoin(now, address ? address.toLowerCase() : 'guest')
    if (!address) {
      this.guestVisits++
      this.guestPlatforms[platform] = (this.guestPlatforms[platform] ?? 0) + 1
      this.save()
      return
    }
    const key = address.toLowerCase()
    const seen = this.visitors.get(key)
    const visitor: Visitor = seen ?? {
      name: name || 'driver',
      address,
      firstSeenAt: now,
      lastSeenAt: now,
      visits: 0,
      races: 0,
      platform,
      os: 'unknown',
      platforms: {}
    }
    visitor.lastSeenAt = now
    visitor.visits++
    visitor.name = name || visitor.name
    visitor.platform = platform
    visitor.os = client.os ?? 'unknown'
    visitor.agent = client.agent
    visitor.platforms[platform] = (visitor.platforms[platform] ?? 0) + 1
    this.visitors.set(key, visitor)
    // Written here as well as after a race: a visitor who looks around and leaves without
    // finishing anything is still a visitor, and waiting for a race to save them means
    // losing every one of them on a quiet afternoon. Arrivals are human-paced, so this is
    // a few writes an hour, not a hot path.
    this.save()
  }

  recordRace(record: RaceRecord): void {
    this.races.push(record)
    while (this.races.length > MAX_RACES) this.races.shift()
    this.enterRecords(record)
    this.countRace(record)
    this.purgeDays(record.endedAt)
    this.dayOn(dateOf(record.endedAt)).races++
    for (const p of record.participants) {
      if (p.bot || !p.address) continue
      const seen = this.visitors.get(p.address.toLowerCase())
      if (seen) seen.races++
    }
    this.save()
  }

  summary(): {
    uniqueVisitors: number
    guestVisits: number
    guestPlatforms: Record<string, number>
    /** Wallets that have joined from each platform at least once. */
    byPlatform: Record<Platform, number>
    races: number
    startedAt: number
    visitors: Visitor[]
    recent: RaceRecord[]
  } {
    const byPlatform: Record<Platform, number> = { desktop: 0, web: 0, mobile: 0, vr: 0, unknown: 0 }
    for (const v of this.visitors.values()) {
      for (const p of PLATFORMS) if ((v.platforms[p] ?? 0) > 0) byPlatform[p]++
    }
    return {
      uniqueVisitors: this.visitors.size,
      guestVisits: this.guestVisits,
      guestPlatforms: { ...this.guestPlatforms },
      byPlatform,
      races: this.races.length,
      startedAt: this.startedAt,
      visitors: [...this.visitors.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt),
      recent: [...this.races].reverse()
    }
  }

  /**
   * The day roll bucketed for the chart, oldest first, with the empty buckets in place: one
   * per UTC day over today, week and month; one per month over the year (the twelve ending
   * this month) and all time (from the first day on the roll).
   */
  activity(range: Range, now = Date.now()): Bucket[] {
    const out: Bucket[] = []
    if (range !== 'year' && range !== 'all') {
      const today = dayOf(now)
      for (let day = today - RANGE_DAYS[range] + 1; day <= today; day++) {
        const date = dateOf(day * DAY_MS)
        const d = this.days.get(date)
        out.push({ date, visitors: d?.visitors ?? 0, joins: d?.joins ?? 0, races: d?.races ?? 0 })
      }
      return out
    }
    const months = new Map<string, Bucket>()
    for (const d of this.days.values()) {
      const month = d.date.slice(0, 7)
      const sum = months.get(month) ?? { date: month, visitors: 0, joins: 0, races: 0 }
      sum.visitors += d.visitors
      sum.joins += d.joins
      sum.races += d.races
      months.set(month, sum)
    }
    // Months count from 0 and may go negative here: Date.UTC normalises both for us.
    const end = new Date(now)
    const year = end.getUTCFullYear()
    let month = end.getUTCMonth() - 11
    if (range === 'all') {
      const first = [...months.keys()].sort()[0]
      month = first ? (Number(first.slice(0, 4)) - year) * 12 + Number(first.slice(5, 7)) - 1 : end.getUTCMonth()
    }
    for (;; month++) {
      const at = new Date(Date.UTC(year, month, 1))
      if (at.getTime() > now) break
      const key = dateOf(at.getTime()).slice(0, 7)
      out.push(months.get(key) ?? { date: key, visitors: 0, joins: 0, races: 0 })
    }
    return out
  }

  /** The date's line of the roll, started at zero if it is the first thing to happen that day. */
  private dayOn(date: string): Day {
    let day = this.days.get(date)
    if (!day) {
      day = { date, visitors: 0, joins: 0, races: 0 }
      this.days.set(date, day)
    }
    return day
  }

  /** A join on the roll: every join counts, a visitor only the first time that day. */
  private countJoin(now: number, who: string): void {
    const date = dateOf(now)
    const day = this.dayOn(date)
    day.joins++
    let seen = this.seenOn.get(date)
    if (!seen) {
      // A new day: the old day's set has done its job and can go.
      this.seenOn.clear()
      seen = new Set()
      this.seenOn.set(date, seen)
    }
    if (seen.has(who)) return
    seen.add(who)
    day.visitors++
  }

  /**
   * The top ten of a circuit and metric over a range of UTC days ending today (`now`), or of
   * all time: one line per driver, fastest first.
   */
  records(track: string, metric: Metric, range: Range, now = Date.now()): Mark[] {
    if (range === 'all') return [...(this.allTime.get(`${track}|${metric}`) ?? [])]
    const today = dayOf(now)
    const out: Mark[] = []
    for (let day = today - RANGE_DAYS[range] + 1; day <= today; day++) {
      for (const mark of this.daily.get(`${track}|${metric}|${day}`) ?? []) place(out, mark)
    }
    return out
  }

  /**
   * Every race metric with a time on this circuit, by laps: `race-1`, `race-3`, ... The keys
   * are read from the right, where the metric is: a circuit's id may hold anything, a `|` too.
   */
  raceMetrics(track: string): Metric[] {
    const laps = new Set<number>()
    for (const key of this.allTime.keys()) {
      const cut = key.lastIndexOf('|')
      const metric = key.slice(cut + 1)
      if (key.slice(0, cut) === track && metric.startsWith('race-')) laps.add(Number(metric.slice(5)))
    }
    return [...laps].sort((a, b) => a - b).map((n) => `race-${n}`)
  }

  /** Races finished on a circuit over a range of UTC days ending today (`now`), or ever. */
  raceCount(track: string, range: Range, now = Date.now()): number {
    if (range === 'all') return this.racedEver.get(track) ?? 0
    const today = dayOf(now)
    let count = 0
    for (let day = today - RANGE_DAYS[range] + 1; day <= today; day++) count += this.raced.get(day)?.get(track) ?? 0
    return count
  }

  /**
   * The circuits with a time in the range, most raced first (and by id among equals, so the
   * order does not shuffle between two reads): what the page offers to pick from. They come
   * from the book and not from the code's list, which knows nothing of the editor's circuits.
   */
  circuits(range: Range, now = Date.now()): { track: string; races: number }[] {
    const tracks = new Set<string>()
    if (range === 'all') {
      for (const key of this.allTime.keys()) tracks.add(key.slice(0, key.lastIndexOf('|')))
    } else {
      const today = dayOf(now)
      const first = today - RANGE_DAYS[range] + 1
      for (const key of this.daily.keys()) {
        const cut = key.lastIndexOf('|')
        const day = Number(key.slice(cut + 1))
        if (day >= first && day <= today) tracks.add(key.slice(0, key.lastIndexOf('|', cut - 1)))
      }
    }
    return [...tracks]
      .map((track) => ({ track, races: this.raceCount(track, range, now) }))
      .sort((a, b) => b.races - a.races || (a.track < b.track ? -1 : 1))
  }

  /** One more race finished on its circuit, on the day it ended. */
  private countRace(record: RaceRecord): void {
    const track = trackOf(record)
    const day = dayOf(record.endedAt)
    const on = this.raced.get(day) ?? new Map<string, number>()
    on.set(track, (on.get(track) ?? 0) + 1)
    this.raced.set(day, on)
    this.racedEver.set(track, (this.racedEver.get(track) ?? 0) + 1)
  }

  /**
   * A race's times into the book. Bots are not drivers, a driver whose reports broke the
   * server's envelopes is not trusted with a time, and unfinished races have no total.
   */
  private enterRecords(record: RaceRecord): boolean {
    const track = trackOf(record)
    let changed = false
    for (const p of record.participants) {
      if (p.bot || (p.infractions ?? 0) > 0) continue
      const base = { track, name: p.name, address: p.address, at: record.endedAt, mode: record.mode }
      if (p.bestLapMs > 0) changed = this.enter({ ...base, metric: 'lap', ms: p.bestLapMs }) || changed
      if (p.finished && p.totalMs && p.totalMs > 0) {
        changed = this.enter({ ...base, metric: `race-${record.laps}`, ms: p.totalMs }) || changed
      }
    }
    return changed
  }

  private enter(mark: Mark): boolean {
    const dayKey = `${mark.track}|${mark.metric}|${dayOf(mark.at)}`
    const allKey = `${mark.track}|${mark.metric}`
    const day = this.daily.get(dayKey) ?? []
    const ever = this.allTime.get(allKey) ?? []
    const changed = place(day, mark)
    const everChanged = place(ever, mark)
    if (day.length > 0) this.daily.set(dayKey, day)
    if (ever.length > 0) this.allTime.set(allKey, ever)
    return changed || everChanged
  }

  /** Day lists and day counts older than a year are no use to any range and go; all-time ones stay. */
  private purgeDays(now: number): void {
    const oldest = dayOf(now) - KEEP_DAYS
    for (const key of this.daily.keys()) {
      if (Number(key.slice(key.lastIndexOf('|') + 1)) < oldest) this.daily.delete(key)
    }
    for (const day of this.raced.keys()) {
      if (day < oldest) this.raced.delete(day)
    }
  }

  private load(): void {
    if (!this.file) return
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as {
        visitors: Partial<Visitor>[]
        races: RaceRecord[]
        guestVisits: number
        guestPlatforms?: Record<string, number>
        records?: { daily: Mark[][]; allTime: Mark[][] }
        raced?: { days: { day: number; tracks: [string, number][] }[]; ever: [string, number][] }
        days?: Day[]
      }
      for (const v of saved.visitors ?? []) {
        if (!v.address) continue
        // A visitor from before v4.1 has no platform on file: unknown until the next join.
        this.visitors.set(v.address.toLowerCase(), {
          ...(v as Visitor),
          platform: v.platform ?? 'unknown',
          os: v.os ?? 'unknown',
          platforms: v.platforms ?? {}
        })
      }
      this.races.push(...(saved.races ?? []).slice(-MAX_RACES))
      this.guestVisits = saved.guestVisits ?? 0
      this.guestPlatforms = saved.guestPlatforms ?? {}
      if (saved.days) {
        for (const day of saved.days) this.days.set(day.date, day)
      } else {
        // A file from before the roll: the races the log still has give it a start, the
        // visitors cannot (the book knows when each was first and last seen, not every day).
        for (const race of this.races) this.dayOn(dateOf(race.endedAt)).races++
      }
      // Today's visitors were counted before the restart, and the wallets last seen today
      // are exactly who they were: rebuilding the set from them keeps a redeploy from
      // counting everyone twice. Guests leave no trace, so one may be counted again.
      const today = dateOf(Date.now())
      if (this.days.has(today)) {
        const seen = new Set<string>()
        for (const [key, v] of this.visitors) if (dateOf(v.lastSeenAt) === today) seen.add(key)
        this.seenOn.set(today, seen)
      }
      if (saved.records) {
        for (const list of saved.records.daily) {
          if (list.length > 0) this.daily.set(`${list[0].track}|${list[0].metric}|${dayOf(list[0].at)}`, list)
        }
        for (const list of saved.records.allTime) {
          if (list.length > 0) this.allTime.set(`${list[0].track}|${list[0].metric}`, list)
        }
      } else {
        // A file from before the record book: seed it from the races the log still has.
        for (const race of this.races) this.enterRecords(race)
      }
      if (saved.raced) {
        for (const { day, tracks } of saved.raced.days) this.raced.set(day, new Map(tracks))
        for (const [track, count] of saved.raced.ever) this.racedEver.set(track, count)
      } else {
        // Likewise for a file from before races were counted per circuit.
        for (const race of this.races) this.countRace(race)
      }
      this.purgeDays(Date.now())
      console.log(
        `[stats] loaded ${this.visitors.size} visitor(s), ${this.races.length} race(s), ` +
          `${this.daily.size} day(s) of records and ${this.days.size} day(s) of activity`
      )
    } catch {
      // No file yet, or an unreadable one: start the book fresh rather than refuse to boot.
    }
  }

  private save(): void {
    if (!this.file) return
    try {
      writeFileSync(
        this.file,
        JSON.stringify({
          visitors: [...this.visitors.values()],
          races: this.races,
          guestVisits: this.guestVisits,
          guestPlatforms: this.guestPlatforms,
          records: { daily: [...this.daily.values()], allTime: [...this.allTime.values()] },
          raced: {
            days: [...this.raced].map(([day, tracks]) => ({ day, tracks: [...tracks] })),
            ever: [...this.racedEver]
          },
          days: [...this.days.values()]
        })
      )
    } catch (error) {
      console.warn(`[stats] could not write ${this.file}: ${String(error)}`)
    }
  }
}
