/**
 * The admin page, rendered as one HTML string.
 *
 * No framework, no client-side code beyond a meta refresh and one `onchange` that saves a
 * click on the circuit picker: it is a page that is read, not used, and anything heavier
 * would be a second thing to deploy and keep working. The activity chart is inline SVG for
 * the same reason: a chart library would be the first dependency of a page that has none.
 * There is no authentication here on purpose — it is expected to sit behind CapRover's own
 * basic auth, which is where a password belongs rather than in the game server.
 *
 * Two things it never does. It never spells out a wallet address: every string from outside
 * reaches the HTML through `escape`, which cuts any address short on the way. And it never
 * lists every circuit's boards: the editor will make circuits by the hundred, so the page
 * shows one, picked from a list the record book provides.
 */

import type { ClientInfo } from '../../shared/protocol'
import { DEFAULT_TRACK, isTrackId, trackById } from '../../shared/tracks'
import type { Bucket, Mark, Range, Stats } from './stats'

const STYLE = `
  :root { color-scheme: dark }
  body { margin: 0; padding: 32px; background: #0b0e14; color: #e8ecf4;
         font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif }
  h1 { font-size: 22px; margin: 0 0 4px; letter-spacing: .02em }
  h2 { font-size: 15px; margin: 32px 0 10px; color: #7f8da8; text-transform: uppercase;
       letter-spacing: .08em; font-weight: 600 }
  .sub { color: #7f8da8; margin: 0 0 26px }
  .cards { display: flex; gap: 14px; flex-wrap: wrap }
  .card { background: #141a26; border: 1px solid #1f2836; border-radius: 10px;
          padding: 16px 20px; min-width: 150px }
  .n { font-size: 30px; font-weight: 650; color: #19d3ff }
  .l { color: #7f8da8; font-size: 13px; text-transform: uppercase; letter-spacing: .06em }
  .mix { color: #6b7a93; font-size: 12px; margin-top: 2px }
  table { border-collapse: collapse; width: 100%; margin-top: 4px }
  th { text-align: left; font-size: 12px; text-transform: uppercase; letter-spacing: .06em;
       color: #7f8da8; border-bottom: 1px solid #1f2836; padding: 8px 10px 8px 0 }
  td { padding: 8px 10px 8px 0; border-bottom: 1px solid #141a26; vertical-align: top }
  .addr { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #c7d2e4 }
  .muted { color: #6b7a93 } .guest { color: #7f8da8; font-style: italic }
  .win { color: #ffd84d } .flag { color: #ff6b6b } .empty { color: #7f8da8; padding: 14px 0 }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; margin: 0 0 10px }
  .tabs a { color: #c7d2e4; text-decoration: none; padding: 5px 12px; border-radius: 999px;
            border: 1px solid #1f2836; font-size: 13px; letter-spacing: .06em }
  .tabs a.on { background: #19d3ff; border-color: #19d3ff; color: #0b0e14; font-weight: 650 }
  .pick { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 0 0 10px }
  .pick label { color: #7f8da8; font-size: 12px; text-transform: uppercase; letter-spacing: .06em }
  .pick select, .pick button { background: #141a26; color: #e8ecf4; border: 1px solid #1f2836;
                               border-radius: 8px; padding: 6px 10px; font: inherit; font-size: 13px }
  .pick select { min-width: 220px; max-width: 100% }
  .pick button { cursor: pointer }
  .boards { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 18px }
  .board { background: #141a26; border: 1px solid #1f2836; border-radius: 10px; padding: 14px 18px }
  .board h3 { margin: 0 0 6px; font-size: 13px; text-transform: uppercase; letter-spacing: .08em; color: #19d3ff }
  .time { font-family: ui-monospace, SFMono-Regular, Menlo, monospace }
  .ex { white-space: nowrap }
  .chart { background: #141a26; border: 1px solid #1f2836; border-radius: 10px; padding: 14px 18px 10px }
  .chart svg { display: block; width: 100%; height: auto; max-width: 960px }
  .legend { display: flex; gap: 18px; flex-wrap: wrap; font-size: 13px; color: #c7d2e4; margin: 0 0 10px }
  .swatch { display: inline-block; width: 12px; height: 12px; border-radius: 3px;
            vertical-align: -1px; margin-right: 6px }
  .chart p { margin: 8px 0 0; font-size: 13px }
`

const RANGES: { id: Range; label: string }[] = [
  { id: 'today', label: 'TODAY' },
  { id: 'week', label: 'WEEK' },
  { id: 'month', label: 'MONTH' },
  { id: 'year', label: 'YEAR' },
  { id: 'all', label: 'ALL TIME' }
]
/** What each range covers, for the chart's summary line. */
const RANGE_TEXT: Record<Range, string> = {
  today: 'Today',
  week: 'Last 7 days',
  month: 'Last 30 days',
  year: 'Last 12 months',
  all: 'All time'
}
/** Race lengths that always get a board, timed or not; others appear once someone sets one. */
const RACE_LAPS = [1, 3, 5]
/** The cards beside "unique wallets": wallets that have joined from each platform. */
const PLATFORM_CARDS: { id: ClientInfo['platform']; label: string }[] = [
  { id: 'desktop', label: 'on desktop' },
  { id: 'web', label: 'on web' },
  { id: 'mobile', label: 'on mobile' },
  { id: 'vr', label: 'in VR' }
]

/**
 * The two series' fills: the page's cyan and gold, stepped down so they read as fills on
 * the dark card and stay apart under every kind of colour blindness (checked, not guessed).
 */
const VISITORS_FILL = '#0a8db3'
const RACES_FILL = '#b98a18'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * `text` with every wallet address in it cut to 0xa1b2...c3d4: the first four digits and the
 * last four, wherever the address is. A driver's name can be one (some clients send the
 * wallet as the name), and the server cuts names to 20 characters, so that one arrives as
 * `0x` and 18 digits: any run of more than eight is cut the same way, without the tail it
 * does not have. Eight digits are what the short form shows, so nothing shorter needs it.
 */
function shortAddresses(text: string): string {
  return text.replace(
    /0x([0-9a-f]{4})([0-9a-f]{5,})/gi,
    (_, head: string, rest: string) => `0x${head}...${rest.length >= 36 ? rest.slice(32, 36) : ''}`
  )
}

/**
 * Every string from outside goes through here on its way into the page, text and attribute
 * alike: made safe as HTML, and with any wallet address in it cut short.
 */
function escape(text: string): string {
  return shortAddresses(text).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string
  )
}

function when(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}

function lap(ms: number): string {
  if (!ms) return '—'
  return `${(ms / 1000).toFixed(2)}s`
}

/** 0:24.21: minutes, seconds and hundredths, the way a lap board reads. */
function clock(ms: number): string {
  const hundredths = Math.round(ms / 10)
  const minutes = Math.floor(hundredths / 6000)
  const seconds = (hundredths % 6000) / 100
  return `${minutes}:${seconds.toFixed(2).padStart(5, '0')}`
}

/** "Mobile · iPhone", "Desktop"...: what the visitor table says about the explorer. */
function explorer(platform: ClientInfo['platform'], os: ClientInfo['os']): string {
  switch (platform) {
    case 'desktop':
      return 'Desktop'
    case 'web':
      return 'Web'
    case 'vr':
      return 'VR'
    case 'mobile':
      return os === 'ios' ? 'Mobile · iPhone' : os === 'android' ? 'Mobile · Android' : 'Mobile'
    default:
      return 'Unknown'
  }
}

/** "3 Nov" for a day bucket, "Nov 2026" for a month one. */
function bucketLabel(date: string): string {
  const [year, month, day] = date.split('-')
  const name = MONTHS[Number(month) - 1]
  return day ? `${Number(day)} ${name}` : `${name} ${year}`
}

/** 1, 2, 5, 10, 20, 50...: the first of those at or above `v`, so the axis reads in round numbers. */
function niceStep(v: number): number {
  const scale = 10 ** Math.floor(Math.log10(Math.max(v, 1)))
  return [1, 2, 5, 10].map((n) => n * scale).find((n) => n >= v) ?? 10 * scale
}

function board(title: string, marks: Mark[]): string {
  const rows = marks
    .map(
      (m, i) => `<tr>
        <td>${i === 0 ? '<span class="win">1.</span>' : `${i + 1}.`}</td>
        <td>${escape(m.name)}${m.address ? '' : ' <span class="guest">guest</span>'}</td>
        <td class="time">${clock(m.ms)}</td>
        <td class="muted">${when(m.at).slice(0, 10)}</td>
      </tr>`
    )
    .join('')
  return `<div class="board"><h3>${escape(title)}</h3>${
    rows
      ? `<table><tr><th>#</th><th>Driver</th><th>Time</th><th>Date</th></tr>${rows}</table>`
      : '<p class="empty">No times yet.</p>'
  }</div>`
}

/** A circuit by the name the code gives it, or by its id if it is one the code never built. */
const circuitName = (id: string): string => (isTrackId(id) ? trackById(id).name : id)

/**
 * The range links, shared by the chart and the records: one `range` drives both. They carry
 * the circuit only when one was asked for; without it each range opens on its own most raced.
 */
function rangeTabs(pinned: string | null, range: Range): string {
  const circuit = pinned === null ? '' : `track=${encodeURIComponent(pinned)}&`
  return `<div class="tabs">${RANGES.map(
    (r) => `<a class="${r.id === range ? 'on' : ''}" href="${escape(`/stats?${circuit}range=${r.id}`)}">${r.label}</a>`
  ).join('')}</div>`
}

/**
 * The circuit picker: a list, because tabs do not survive hundreds of circuits, in a plain
 * GET form, so it works with no script at all. With script, choosing an option sends the
 * form and the button is a click saved.
 */
function circuitPicker(circuits: { track: string; races: number }[], track: string, range: Range): string {
  const options = circuits
    .map(
      (c) =>
        `<option value="${escape(c.track)}"${c.track === track ? ' selected' : ''}>${escape(circuitName(c.track))} · ${c.races} race${c.races === 1 ? '' : 's'}</option>`
    )
    .join('')
  return `<form class="pick" method="get" action="/stats">
    <input type="hidden" name="range" value="${range}">
    <label for="track">Circuit</label>
    <select id="track" name="track" onchange="this.form.submit()">${options}</select>
    <button type="submit">Show</button>
  </form>`
}

/**
 * Unique visitors and finished races per bucket as grouped bars: a `<g class="bars">` per
 * bucket with the two bars side by side, a quiet grid behind them and the labels in the
 * page's muted ink. Every bar carries its value in a `<title>`, which is the tooltip a
 * browser gives for free, and the summary line under the chart says the totals in words.
 */
function activityChart(buckets: Bucket[], range: Range): string {
  const W = 960
  const H = 280
  const left = 44
  const right = 12
  const top = 16
  const bottom = 36
  const plotW = W - left - right
  const plotH = H - top - bottom
  const base = H - bottom

  const peak = Math.max(1, ...buckets.map((b) => Math.max(b.visitors, b.races)))
  const step = niceStep(peak / 4)
  const scaleMax = step * Math.ceil(peak / step)
  const y = (v: number) => base - (v / scaleMax) * plotH

  const grid: string[] = []
  for (let v = 0; v <= scaleMax; v += step) {
    grid.push(
      `<line x1="${left}" x2="${W - right}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="${v === 0 ? '#2a3444' : '#1f2836'}"/>` +
        `<text x="${left - 8}" y="${y(v).toFixed(1)}" text-anchor="end" dominant-baseline="middle" fill="#7f8da8" font-size="12">${v}</text>`
    )
  }

  const n = buckets.length
  const slot = plotW / n
  // Two bars, a 2px gap between them, and never wider than reads as a bar on a quiet day.
  const group = Math.min(slot * 0.72, 64)
  const bar = (group - 2) / 2
  // At most twelve labels along the axis, or thirty days would run into each other.
  const every = Math.ceil(n / 12)
  const bars = buckets.map((b, i) => {
    const centre = left + slot * (i + 0.5)
    const x0 = centre - group / 2
    const label = bucketLabel(b.date)
    const rect = (x: number, v: number, fill: string, what: string) =>
      v > 0
        ? `<rect x="${x.toFixed(1)}" y="${y(v).toFixed(1)}" width="${bar.toFixed(1)}" height="${(base - y(v)).toFixed(1)}" rx="2" fill="${fill}"><title>${label}: ${v} ${what}</title></rect>`
        : ''
    const tick =
      i % every === 0
        ? `<text x="${centre.toFixed(1)}" y="${base + 18}" text-anchor="middle" fill="#7f8da8" font-size="12">${label}</text>`
        : ''
    return `<g class="bars">${rect(x0, b.visitors, VISITORS_FILL, 'unique visitors')}${rect(x0 + bar + 2, b.races, RACES_FILL, 'races completed')}${tick}</g>`
  })

  const visitors = buckets.reduce((sum, b) => sum + b.visitors, 0)
  const races = buckets.reduce((sum, b) => sum + b.races, 0)
  const summary = `${RANGE_TEXT[range]}: ${visitors} unique visitor${visitors === 1 ? '' : 's'}, ${races} race${races === 1 ? '' : 's'} completed.`
  return `<div class="chart">
    <div class="legend"><span><span class="swatch" style="background:${VISITORS_FILL}"></span>Unique visitors</span><span><span class="swatch" style="background:${RACES_FILL}"></span>Races completed</span></div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${summary}"><title>${summary}</title>${grid.join('')}${bars.join('')}</svg>
    <p class="muted">${summary} ${n === 1 ? 'One bar group' : `${n} bar groups`}, ${range === 'year' || range === 'all' ? 'one per month' : 'one per day'}.</p>
  </div>`
}

/** The record boards of one circuit over one range. */
function boards(stats: Stats, track: string, range: Range): string {
  const laps = new Set(RACE_LAPS)
  for (const metric of stats.raceMetrics(track)) laps.add(Number(metric.slice(5)))
  return `<div class="boards">${[
    board('Best lap', stats.records(track, 'lap', range)),
    ...[...laps]
      .sort((a, b) => a - b)
      .map((n) => board(`Best race · ${n} lap${n === 1 ? '' : 's'}`, stats.records(track, `race-${n}`, range)))
  ].join('')}</div>`
}

export function statsPage(
  stats: Stats,
  engine: string,
  rooms: number,
  players: number,
  query = new URLSearchParams()
): string {
  const range = RANGES.find((r) => r.id === query.get('range'))?.id ?? 'all'
  // The circuits to pick from are the ones with a time in the range, most raced first, and
  // the most raced is what opens when none is asked for. One that is asked for stays put
  // across ranges, even where it has no times yet, as long as the code or the book has
  // heard of it; it then joins the list, so the picker always shows what the boards show.
  const circuits = stats.circuits(range)
  const asked = query.get('track')
  const heardOf = (id: string) =>
    isTrackId(id) || stats.raceCount(id, 'all') > 0 || stats.records(id, 'lap', 'all').length > 0
  const pinned = asked !== null && (circuits.some((c) => c.track === asked) || heardOf(asked)) ? asked : null
  const track = pinned ?? circuits[0]?.track ?? DEFAULT_TRACK
  if (!circuits.some((c) => c.track === track)) circuits.push({ track, races: stats.raceCount(track, range) })

  const s = stats.summary()
  const platformCards = PLATFORM_CARDS.map(
    (p) => `<div class="card"><div class="n">${s.byPlatform[p.id]}</div><div class="l">${p.label}</div></div>`
  ).join('')
  // Guests are one visitor between them, so their platforms are a mix under one number.
  const guestMix = PLATFORM_CARDS.filter((p) => s.guestPlatforms[p.id])
    .map((p) => `${p.id} ${s.guestPlatforms[p.id]}`)
    .join(' · ')
  const visitors = s.visitors
    .map(
      (v) => `<tr>
        <td>${escape(v.name)}</td>
        <td class="addr">${escape(v.address ?? '')}</td>
        <td class="ex" title="${escape(v.agent ?? '')}">${explorer(v.platform, v.os)}</td>
        <td>${v.visits}</td>
        <td>${v.races}</td>
        <td class="muted">${when(v.firstSeenAt)}</td>
        <td class="muted">${when(v.lastSeenAt)}</td>
      </tr>`
    )
    .join('')

  const races = s.recent
    .map((r) => {
      const field = [...r.participants]
        .sort((a, b) => a.rank - b.rank)
        .map((p) => {
          const who = p.address
            ? `<span class="addr">${escape(p.address)}</span>`
            : `<span class="guest">guest</span>`
          const tag = p.bot ? ' <span class="muted">(bot)</span>' : ''
          const name = `${escape(p.name)}${tag}`
          const place = p.rank === 1 ? `<span class="win">1.</span>` : `${p.rank}.`
          const ping = p.rtt ? ` · ping ${p.rtt.median} ms <span class="muted">(p95 ${p.rtt.p95})</span>` : ''
          // Not in the record book: the server could not accept some of what this client said.
          const flagged = p.infractions
            ? ` · <span class="flag">${p.infractions} infraction${p.infractions === 1 ? '' : 's'}, no records</span>`
            : ''
          return `<div>${place} ${name} — ${who} · ${p.laps} lap(s) · best ${lap(p.bestLapMs)} · ${p.score} pts${ping}${
            p.finished ? '' : ' · <span class="muted">unfinished</span>'
          }${flagged}</div>`
        })
        .join('')
      return `<tr>
        <td class="muted">${when(r.startedAt)}</td>
        <td>${escape(r.mode)} · ${r.laps} lap(s) · ${Math.round((r.endedAt - r.startedAt) / 1000)}s</td>
        <td>${field}</td>
      </tr>`
    })
    .join('')

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>ELON RACE — stats</title>
<style>${STYLE}</style></head>
<body>
  <h1>ELON RACE</h1>
  <p class="sub">${escape(engine)} · ${rooms} room(s) · ${players} online · up since ${when(s.startedAt)}</p>
  <div class="cards">
    <div class="card"><div class="n">${s.uniqueVisitors}</div><div class="l">unique wallets</div></div>
    ${platformCards}
    <div class="card"><div class="n">${s.guestVisits}</div><div class="l">guest joins</div>${
      guestMix ? `<div class="mix">${guestMix}</div>` : ''
    }</div>
    <div class="card"><div class="n">${s.races}</div><div class="l">races logged</div></div>
  </div>

  <h2>Activity</h2>
  ${rangeTabs(pinned, range)}
  ${activityChart(stats.activity(range), range)}

  <h2>Records</h2>
  ${circuitPicker(circuits, track, range)}
  ${rangeTabs(pinned, range)}
  ${boards(stats, track, range)}

  <h2>Visitors</h2>
  ${
    visitors
      ? `<table><tr><th>Name</th><th>Address</th><th>Explorer</th><th>Joins</th><th>Races</th><th>First seen</th><th>Last seen</th></tr>${visitors}</table>`
      : '<p class="empty">No signed-in visitors yet.</p>'
  }

  <h2>Races</h2>
  ${
    races
      ? `<table><tr><th>When</th><th>Race</th><th>Field</th></tr>${races}</table>`
      : '<p class="empty">No races finished yet.</p>'
  }
</body></html>`
}
