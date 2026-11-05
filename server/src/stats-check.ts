/**
 * Checks the record book with synthetic races on chosen dates: what each range (today,
 * week, month, year, all time) includes, that bots do not count, one line per driver, the
 * top-ten cap, the yearly purge, and that all of it survives writing the file and reading it
 * back, including a file from before there were records or more than one circuit. Then the
 * visitor book (v4.1): the explorer each visitor last used and their joins by platform, the
 * day roll behind the activity chart with guests as one visitor, and the page that shows it:
 * no wallet address spelt out anywhere in its HTML, and one circuit's boards picked from a
 * list that holds up with hundreds of circuits the code has never heard of.
 *
 *   npm run test:stats
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientInfoOf, Stats, type Participant, type RaceRecord } from './stats'
import { statsPage } from './stats-page'

const DAY = 86_400_000
const now = Date.now()
const month = (ms: number) => new Date(ms).toISOString().slice(0, 7)
const dir = mkdtempSync(join(tmpdir(), 'roadster-stats-'))
const file = join(dir, 'stats.json')

let failed = 0
function check(what: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`)
  if (!ok) failed++
}

/** An address that looks like one, per name: the name's bytes in hex, padded to 40 digits. */
const wallet = (name: string) => `0x${Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40)}`
/** The same address the way the page is allowed to show it. */
const short = (name: string) => `${wallet(name).slice(0, 6)}...${wallet(name).slice(-4)}`
/** More of an address than the short form shows: `0x` and a run of over eight digits. */
const SPELT_OUT = /0x[0-9a-f]{9,}/i

function driver(name: string, bestLapMs: number, totalMs: number, extra: Partial<Participant> = {}): Participant {
  return {
    name,
    address: wallet(name),
    rank: 1,
    laps: 3,
    bestLapMs,
    totalMs,
    score: 0,
    finished: totalMs > 0,
    bot: false,
    ...extra
  }
}

function race(daysAgo: number, track: string, laps: number, participants: Participant[]): RaceRecord {
  const endedAt = now - daysAgo * DAY
  return { startedAt: endedAt - 90_000, endedAt, mode: 'multiplayer', track, laps, participants }
}

try {
  console.log('record book:')
  const stats = new Stats(file)
  // Oldest first, as a real server would see them.
  stats.recordRace(race(400, 'city', 3, [driver('ancient', 20_000, 70_000)]))
  stats.recordRace(race(200, 'city', 3, [driver('spring', 21_000, 71_000)]))
  stats.recordRace(race(20, 'city', 3, [driver('lastmonth', 22_000, 72_000)]))
  stats.recordRace(race(3, 'city', 3, [driver('thisweek', 23_000, 73_000)]))
  stats.recordRace(
    race(0, 'city', 3, [
      driver('today', 24_210, 74_000),
      driver('robot', 1_000, 10_000, { bot: true }),
      driver('walker', 0, 0, { address: undefined, finished: false })
    ])
  )
  // The same driver twice today: only the better time stands.
  stats.recordRace(race(0, 'city', 3, [driver('today', 24_500, 73_500)]))
  stats.recordRace(race(0, 'skyline', 1, [driver('sky', 30_000, 31_000)]))
  // Faster than anyone, but the server turned some of its reports down: no records.
  stats.recordRace(race(0, 'skyline', 1, [driver('flagged', 10_000, 11_000, { infractions: 3 })]))
  stats.recordRace(race(0, 'city', 5, [driver('long', 25_000, 130_000)]))

  const names = (track: string, metric: string, range: Parameters<Stats['records']>[2], s = stats) =>
    s.records(track, metric, range, now).map((m) => m.name)
  const expect = (what: string, got: string[], want: string[]) =>
    check(what, JSON.stringify(got) === JSON.stringify(want), `got ${got.join(', ') || 'none'}`)

  expect('today: only today', names('city', 'lap', 'today'), ['today', 'long'])
  expect('week: today and 3 days ago', names('city', 'lap', 'week'), ['thisweek', 'today', 'long'])
  expect('month: back to 20 days', names('city', 'lap', 'month'), ['lastmonth', 'thisweek', 'today', 'long'])
  expect('year: back to 200 days', names('city', 'lap', 'year'), ['spring', 'lastmonth', 'thisweek', 'today', 'long'])
  expect('all time keeps the 400-day lap after the purge', names('city', 'lap', 'all'), [
    'ancient',
    'spring',
    'lastmonth',
    'thisweek',
    'today',
    'long'
  ])
  check('bots never count', !names('city', 'lap', 'all').includes('robot'))
  const mine = stats.records('city', 'race-3', 'today', now)
  check('one line per driver, at their best', mine.length === 1 && mine[0].ms === 73_500, `${mine.map((m) => m.ms).join(', ')}`)
  expect('race totals are per lap count', names('city', 'race-5', 'all'), ['long'])
  expect('circuits are kept apart', names('skyline', 'race-1', 'all'), ['sky'])
  check('a driver with infractions is not in the book', !names('skyline', 'lap', 'all').includes('flagged'))
  check('race lengths with times are listed', JSON.stringify(stats.raceMetrics('city')) === '["race-3","race-5"]')

  // Fifteen drivers on one day: ten places, and today's faster lap ahead of them all.
  for (let i = 0; i < 15; i++) stats.recordRace(race(1, 'skyline', 3, [driver(`d${i}`, 40_000 + i * 100, 0)]))
  expect('ten places, the fastest ten', names('skyline', 'lap', 'week'), ['sky', ...[...Array(9).keys()].map((i) => `d${i}`)])

  console.log('visitors and the day roll:')
  const yesterday = now - DAY
  // Joins in the order a server sees them: yesterday's first. Andy plays from a desktop,
  // then twice from an Android phone; the table shows the last one, the count keeps both.
  stats.sawVisitor('andy', wallet('andy'), { platform: 'desktop', os: 'windows', agent: 'Windows NT 10.0' }, yesterday)
  stats.sawVisitor('guest', undefined, { platform: 'web' }, yesterday)
  stats.sawVisitor('andy', wallet('andy'), { platform: 'mobile', os: 'android', agent: 'Linux; Android 14' }, now)
  stats.sawVisitor('andy', wallet('andy'), { platform: 'mobile', os: 'android' }, now)
  stats.sawVisitor('bea', wallet('bea'), { platform: 'web', os: 'mac' }, now)
  stats.sawVisitor('guest', undefined, { platform: 'mobile', os: 'ios' }, now)
  stats.sawVisitor('guest', undefined, { platform: 'desktop' }, now)
  const s = stats.summary()
  const andy = s.visitors.find((v) => v.name === 'andy')
  check('the last explorer stands', andy?.platform === 'mobile' && andy.os === 'android', `${andy?.platform} ${andy?.os}`)
  check('joins are counted per platform', JSON.stringify(andy?.platforms) === '{"desktop":1,"mobile":2}', JSON.stringify(andy?.platforms))
  check(
    'wallets by platform',
    JSON.stringify(s.byPlatform) === '{"desktop":1,"web":1,"mobile":1,"vr":0,"unknown":0}',
    JSON.stringify(s.byPlatform)
  )
  check(
    'guests are one visitor with a mixed count',
    s.guestVisits === 3 && JSON.stringify(s.guestPlatforms) === '{"web":1,"mobile":1,"desktop":1}',
    JSON.stringify(s.guestPlatforms)
  )
  const week = stats.activity('week', now)
  const [ago1, today] = week.slice(-2)
  check('seven buckets for the week', week.length === 7, `${week.length}`)
  check(
    'today: three visitors (guests as one), five joins, five races',
    today.visitors === 3 && today.joins === 5 && today.races === 5,
    `${today.visitors} visitors, ${today.joins} joins, ${today.races} races`
  )
  check(
    'yesterday: two visitors, two joins, fifteen races',
    ago1.visitors === 2 && ago1.joins === 2 && ago1.races === 15,
    `${ago1.visitors} visitors, ${ago1.joins} joins, ${ago1.races} races`
  )
  check('thirty buckets for the month', stats.activity('month', now).length === 30)
  const year = stats.activity('year', now)
  check('year: the twelve months ending this one', year.length === 12 && year[11].date === month(now), `${year.length}, last ${year[11]?.date}`)
  const all = stats.activity('all', now)
  check(
    'all time: from the first month on the roll, every race counted',
    all[0].date === month(now - 400 * DAY) && all[all.length - 1].date === month(now) && all.reduce((n, b) => n + b.races, 0) === 24,
    `${all[0].date} to ${all[all.length - 1].date}, ${all.reduce((n, b) => n + b.races, 0)} races`
  )
  const junk = clientInfoOf({ platform: 'toaster', os: 42, agent: 'x'.repeat(200) })
  check('a client outside the contract reads unknown, agent cut to 120', junk.platform === 'unknown' && junk.os === 'unknown' && junk.agent?.length === 120)
  check('no client at all is fine', clientInfoOf(undefined).platform === 'unknown' && clientInfoOf('mobile').platform === 'unknown')

  console.log('persistence:')
  const reloaded = new Stats(file)
  for (const range of ['today', 'week', 'month', 'year', 'all'] as const) {
    expect(`${range} reads back the same`, names('city', 'lap', range, reloaded), names('city', 'lap', range))
  }
  expect('skyline reads back the same', names('skyline', 'lap', 'week', reloaded), names('skyline', 'lap', 'week'))
  const r = reloaded.summary()
  const andyAgain = r.visitors.find((v) => v.name === 'andy')
  check(
    'platform and the count per platform read back the same',
    andyAgain?.platform === 'mobile' && andyAgain.os === 'android' && JSON.stringify(andyAgain.platforms) === JSON.stringify(andy?.platforms)
  )
  check('the guest mix reads back the same', JSON.stringify(r.guestPlatforms) === JSON.stringify(s.guestPlatforms))
  check('the day roll reads back the same', JSON.stringify(reloaded.activity('week', now)) === JSON.stringify(week))
  // The set of who was counted today is memory only; the wallets last seen today rebuild it.
  reloaded.sawVisitor('andy', wallet('andy'), { platform: 'desktop' }, now)
  const after = reloaded.activity('today', now)[0]
  check('after a restart a wallet seen today is not a new visitor', after.visitors === 3 && after.joins === 6, `${after.visitors} visitors, ${after.joins} joins`)

  console.log('a file from before the record book and the roll:')
  writeFileSync(
    file,
    JSON.stringify({
      visitors: [{ name: 'old', address: wallet('old'), firstSeenAt: now - DAY, lastSeenAt: now - DAY, visits: 2, races: 0 }],
      guestVisits: 0,
      races: [{ startedAt: now - 100_000, endedAt: now - 10_000, mode: 'solo', laps: 3, participants: [driver('old', 26_000, 0)] }]
    })
  )
  const old = new Stats(file)
  expect('races without a circuit are CITY, and seed the book', names('city', 'lap', 'today', old), ['old'])
  const oldVisitor = old.summary().visitors[0]
  check('a visitor from before v4.1 reads unknown', oldVisitor?.platform === 'unknown' && JSON.stringify(oldVisitor.platforms) === '{}')
  const oldToday = old.activity('today', now)[0]
  check('the logged races seed the roll, visitors start at zero', oldToday.races === 1 && oldToday.visitors === 0 && oldToday.joins === 0)
  check(
    'and they seed the races per circuit',
    JSON.stringify(old.circuits('today', now)) === '[{"track":"city","races":1}]',
    JSON.stringify(old.circuits('today', now))
  )

  console.log('page:')
  const page = statsPage(stats, 'cannon-es', 1, 0, new URLSearchParams('track=city&range=week'))
  check('times read 0:24.21', page.includes('0:24.21'))
  check('the range links keep the circuit that was asked for', page.includes('href="/stats?track=city&amp;range=today"') && page.includes('ALL TIME'))
  check('the picker shows the circuit by its name, selected', page.includes('<option value="city" selected>CITY · 4 races</option>'))
  check('boards for 1, 3 and 5 laps', ['1 lap<', '3 laps', '5 laps'].every((t) => page.includes(t)))
  check('the race log marks the driver with infractions', page.includes('3 infractions, no records'))
  check('the visitor table has an Explorer column', page.includes('<th>Explorer</th>'))
  check('an Android visitor reads Mobile · Android, a web one Web', page.includes('>Mobile · Android<') && page.includes('>Web<'))
  check('cards by platform', ['on desktop', 'on web', 'on mobile', 'in VR'].every((t) => page.includes(t)))
  check('the guest card shows the mix, in card order', page.includes('desktop 1 · web 1 · mobile 1'))
  const groups = (html: string) => (html.match(/<g class="bars">/g) ?? []).length
  check('the chart is inline SVG with one bar group per day of the week', page.includes('<svg') && groups(page) === 7, `${groups(page)} groups`)
  check('the chart says its totals in words', page.includes('Last 7 days: 5 unique visitors, 21 races completed.'))
  check('today: one bar group', groups(statsPage(stats, 'cannon-es', 1, 0, new URLSearchParams('range=today'))) === 1)
  const defaults = statsPage(stats, 'cannon-es', 1, 0)
  check(
    'no query: all time, on the most raced circuit, and the range links pin none',
    defaults.includes('<option value="skyline" selected>SKYLINE · 17 races</option>') && defaults.includes('href="/stats?range=week"')
  )
  check('all time: one bar group per month on the roll', groups(defaults) === all.length, `${groups(defaults)} of ${all.length}`)

  console.log('addresses:')
  // Andy is a visitor and "today" holds records: two wallets the page has every reason to show.
  check(
    'no page spells out an address, anywhere in its HTML',
    !SPELT_OUT.test(page) && !SPELT_OUT.test(defaults),
    `${page.match(SPELT_OUT)?.[0] ?? defaults.match(SPELT_OUT)?.[0] ?? 'none'}`
  )
  check('a visitor reads 0x, four digits, three dots and four more', page.includes(`<td class="addr">${short('andy')}</td>`), short('andy'))
  check('and so does a record holder in the race log', page.includes(`<span class="addr">${short('today')}</span>`), short('today'))
  check(
    'the book still keeps the whole address',
    andy?.address === wallet('andy') && stats.records('city', 'lap', 'today', now)[0]?.address === wallet('today')
  )
  // Some clients send the wallet as the name. The join cuts names to 20 characters, so the
  // book holds `0x` and 18 digits; a whole one is here too, as an older book may have it.
  const anon = '0xA1b2C3d4E5f60718293a4B5c6D7e8F9012c3D4e5'
  const named = new Stats('')
  named.sawVisitor(anon.slice(0, 20), anon, { platform: 'desktop', agent: `probe ${anon}` }, now)
  named.recordRace(
    race(0, 'city', 3, [
      driver(anon, 24_000, 74_000, { address: anon }),
      driver(anon.slice(0, 20), 25_000, 75_000, { address: wallet('cut') })
    ])
  )
  const namedPage = statsPage(named, 'cannon-es', 1, 0)
  check('a driver named after a wallet is cut short too', !SPELT_OUT.test(namedPage) && namedPage.includes('<td>0xA1b2...D4e5</td>'), `${namedPage.match(SPELT_OUT)?.[0] ?? 'none spelt out'}`)
  check('so is the 20-character cut of one, with no tail to show', namedPage.includes('<td>0xA1b2...</td>'))
  check('and one inside an attribute', namedPage.includes('title="probe 0xA1b2...D4e5"'))

  console.log('hundreds of circuits:')
  // Three hundred circuits the code has never heard of, raced one to five times each.
  const many = new Stats('')
  const circuit = (i: number) => `editor-${String(i).padStart(3, '0')}`
  const racesOn = (i: number) => 1 + ((i * 7) % 5)
  for (let i = 0; i < 300; i++) {
    for (let n = 0; n < racesOn(i); n++) many.recordRace(race(0, circuit(i), 3, [driver(`pilot${i}`, 30_000 + n * 10, 95_000 + n * 10)]))
  }
  const order = [...Array(300).keys()].sort((a, b) => racesOn(b) - racesOn(a) || a - b).map(circuit)
  const options = (html: string) => [...html.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])
  const boardCount = (html: string) => (html.match(/<div class="board">/g) ?? []).length
  const manyPage = statsPage(many, 'cannon-es', 1, 0)
  check(
    'a select with one option per circuit, most raced first',
    manyPage.includes('<select id="track" name="track"') && JSON.stringify(options(manyPage)) === JSON.stringify(order),
    `${options(manyPage).length} options, first ${options(manyPage)[0]}`
  )
  check(
    'in a GET form with the range hidden and a button, so it works without script',
    manyPage.includes('<form class="pick" method="get" action="/stats">') &&
      manyPage.includes('<input type="hidden" name="range" value="all">') &&
      manyPage.includes('<button type="submit">')
  )
  check('the most raced circuit opens by default', manyPage.includes(`<option value="${order[0]}" selected>${order[0]} · 5 races</option>`))
  check('the boards of one circuit, not of three hundred', boardCount(manyPage) === 4, `${boardCount(manyPage)} boards`)
  const weight = Buffer.byteLength(manyPage)
  check('the page stays under 200 KB', weight < 200_000, `${(weight / 1000).toFixed(1)} KB`)
  const picked = statsPage(many, 'cannon-es', 1, 0, new URLSearchParams({ track: circuit(123), range: 'today' }))
  check(
    'a circuit the code does not know goes by its id, and can be picked',
    picked.includes(`<option value="editor-123" selected>editor-123 · ${racesOn(123)} race`) &&
      picked.includes('<td>pilot123</td>') &&
      boardCount(picked) === 4 &&
      picked.includes('href="/stats?track=editor-123&amp;range=week"')
  )

  // An id can hold anything; this one has the book's own key separator and what HTML minds.
  const odd = 'neo<tokyo>|"2"&co'
  const few = new Stats(join(dir, 'circuits.json'))
  few.recordRace(race(40, 'editor-old', 3, [driver('oldie', 26_000, 76_000)]))
  few.recordRace(race(2, 'city', 3, [driver('cy', 24_000, 74_000)]))
  few.recordRace(race(0, odd, 1, [driver('ody', 31_000, 32_000)]))
  few.recordRace(race(0, odd, 1, [driver('ody', 30_500, 31_500)]))
  const listed = (range: Parameters<Stats['circuits']>[0], s = few) => JSON.stringify(s.circuits(range, now))
  check('today: only the circuit with a time today', listed('today') === JSON.stringify([{ track: odd, races: 2 }]), listed('today'))
  check(
    'all time: most raced first, then by id',
    listed('all') === JSON.stringify([{ track: odd, races: 2 }, { track: 'city', races: 1 }, { track: 'editor-old', races: 1 }]),
    listed('all')
  )
  expect('an id with a | in it keeps its times', names(odd, 'lap', 'today', few), ['ody'])
  check('and its race lengths', JSON.stringify(few.raceMetrics(odd)) === '["race-1"]', JSON.stringify(few.raceMetrics(odd)))
  const oddPage = statsPage(few, 'cannon-es', 1, 0, new URLSearchParams({ track: odd, range: 'week' }))
  check(
    'an awkward id is escaped, selected and linked, and the page is whole',
    oddPage.includes('<option value="neo&lt;tokyo&gt;|&quot;2&quot;&amp;co" selected>neo&lt;tokyo&gt;|&quot;2&quot;&amp;co · 2 races</option>') &&
      !oddPage.includes('<tokyo>') &&
      oddPage.includes('href="/stats?track=neo%3Ctokyo%3E%7C%222%22%26co&amp;range=today"') &&
      oddPage.includes('<td>ody</td>') &&
      oddPage.trimEnd().endsWith('</body></html>')
  )
  const nowhere = statsPage(few, 'cannon-es', 1, 0, new URLSearchParams({ track: 'nowhere', range: 'week' }))
  check('a circuit nobody has heard of falls back to the most raced', nowhere.includes('<option value="neo&lt;tokyo&gt;|&quot;2&quot;&amp;co" selected>') && !nowhere.includes('nowhere'))
  const quiet = statsPage(few, 'cannon-es', 1, 0, new URLSearchParams({ track: 'editor-old', range: 'today' }))
  check(
    'a circuit asked for stays over a range where it has no times',
    quiet.includes('<option value="editor-old" selected>editor-old · 0 races</option>') &&
      (quiet.match(/No times yet\./g) ?? []).length === 4 &&
      options(quiet).length === 2
  )
  const fewAgain = new Stats(join(dir, 'circuits.json'))
  check(
    'circuits and their race counts read back the same',
    listed('all', fewAgain) === listed('all') && listed('week', fewAgain) === listed('week') && listed('today', fewAgain) === listed('today')
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) {
  console.log(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nstats: ok')
