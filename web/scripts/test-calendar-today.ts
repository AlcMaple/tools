import { arrangeWeek, calendarWeek } from '../src/calendarWeek'
import { applySchedule } from '../server/bgm/schedule'
import type { CalendarWeekday } from '../server/bgm/calendar'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAgentUiFixture, fixtureBrowserEnv } from './agent-ui-fixture'

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
const profile = mkdtempSync(join(tmpdir(), 'calendar-today-browser-'))
try {
  const labels = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日']
  const data: CalendarWeekday[] = labels.map((label, day) => ({
    id: day + 1,
    label,
    items: Array.from({ length: 4 }, (_, item) => ({
      id: 5000 + day * 10 + item,
      name: '周历定位夹具 ' + (day + 1) + '-' + (item + 1),
      name_cn: '周历定位夹具 ' + (day + 1) + '-' + (item + 1),
      url: '', cover: '', airDate: '2026-09-01', episodes: 12, score: 0,
    })),
  }))
  const sample = structuredClone(data)
  const schedule = ['14:30', '', '12:55', '14:30'].map((time, index) => ({
    sites: [{ site: 'bangumi', id: String(5020 + index) }],
    broadcast: time && 'R/2026-12-16T' + time + ':00.000Z/P7D',
  }))
  schedule.push({ sites: [{ site: 'bangumi', id: '5060' }], broadcast: 'R/2026-12-20T17:00:00Z/P7D' })
  schedule.push({ sites: [{ site: 'bangumi', id: '5062' }], broadcast: 'R/2026-12-20T15:45:00Z/P7D' })
  schedule.push({ sites: [{ site: 'bangumi', id: '5063' }], broadcast: 'R/2026-12-16T15:45:00Z/P7D' })
  applySchedule(sample, schedule)
  const week = calendarWeek(Date.parse('2026-12-13T16:00:00Z'))
  assert.equal(week.today, 1)
  const sorted = arrangeWeek(sample, week.start)
  assert.deepEqual(sorted[2].items.map(item => [item.id, item.time]), [
    [5022, '20:55'], [5020, '22:30'], [5023, '22:30'], [5021, undefined],
  ])
  assert.deepEqual(sorted[0].items.map(item => item.id), [5000, 5001, 5002, 5003])
  assert.deepEqual(sorted[6].items.map(item => [item.id, item.time, item.nextDay]), [
    [5062, '23:45', false], [5060, '01:00', true], [5061, undefined, undefined], [5063, undefined, undefined],
  ])
  assert.equal(arrangeWeek(sample, week.start - 604800000)[2].items[0].time, undefined)
  console.log('PASS calendar: stable ties, unknown last, Sunday stays Sunday, next-day 01:00 after 23:45, no pre-premiere time')
  data[6].items[0].weekly = { start: Date.parse('2020-01-05T17:00:00Z') }
  data[2].items[0].id = 103
  data[2].items[0].name_cn = '周三长番名'.repeat(12)
  data[2].items[0].weekly = { start: Date.parse('2020-01-01T12:55:00Z') }
  const file = join(process.cwd(), 'data/calendar-cache.json')
  const get = (query: string) => fixture.originalFetch(fixture.origin + '/api/calendar?' + query)
  const at = Date.now()
  const expired = at - 8 * 86400_000
  writeFileSync(file, JSON.stringify({ at: expired, data }))
  const check = await get('snapshot=1&since=' + expired)
  assert.equal(check.status, 204)
  assert.equal(check.headers.get('cache-control'), 'no-store')
  const changed = structuredClone(data)
  changed[0].items[0].cover = '/new-cover.jpg'
  writeFileSync(file, JSON.stringify({ at: at - 600_000, data: changed }))
  const updated = await get('snapshot=1&since=' + expired)
  assert.equal((await updated.json()).data[0].items[0].cover, '/new-cover.jpg')
  writeFileSync(file, JSON.stringify({ at, data }))
  assert.equal((await get('force=1&since=' + expired)).status, 200)
  assert.equal((await get('force=1&since=' + at)).status, 204)
  assert.equal(fixture.metrics.externalRequests, 0)
  console.log('PASS calendar: expired snapshot, changed cover, manual cooldown, zero external requests')
  // 登录用例只验证追番筛选，补全夹具字段避免触发追番页的在线资料回填
  fixture.db.prepare(`UPDATE tracks SET cover='/fixture.jpg', bgm_tags='["测试"]', aliases='["fixture"]',
    air_date='2020-01-01', score=8 WHERE user_id=?`).run(fixture.alice)
  const env = fixtureBrowserEnv(fixture.browserOrigin)
  const electron = createRequire(import.meta.url)('electron') as string
  const runner = fileURLToPath(new URL('./calendar-today-browser.cjs', import.meta.url))
  const child = spawn(electron, [runner, profile], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', data => { output += String(data); process.stdout.write(data) })
  child.stderr.on('data', data => process.stderr.write(data))
  const timer = setTimeout(() => child.kill('SIGTERM'), 90_000)
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => clearTimeout(timer))
  assert.equal(code, 0, 'CALENDAR_TODAY_BROWSER_EXIT: ' + code)
  assert.match(output, /CALENDAR_TODAY_CASES_COMPLETE=4/, 'all four viewport/layout cases must complete')
  const clock = Date.now
  const blockedFetch = globalThis.fetch
  const upstream: string[] = []
  try {
    globalThis.fetch = async input => {
      upstream.push(String(input))
      return Response.json([])
    }
    const login = await fixture.originalFetch(fixture.origin + '/__agent-test/login/alice', { redirect: 'manual' })
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const manual = async (minutes: number, ip: number, expected: number, signed = false) => {
      Date.now = () => at + minutes * 60_000
      const response = await fixture.originalFetch(fixture.origin + '/api/calendar?force=1&since=' + expired, {
        headers: { 'x-real-ip': '192.0.2.' + ip, ...(signed ? { cookie } : {}) },
      })
      assert.equal(response.status, 200)
      const result = await response.json()
      assert.equal(result.updatedAt, at)
      assert.equal(result.data[0].items[0].id, data[0].items[0].id)
      assert.equal(upstream.length, expected, 'minute ' + minutes)
    }
    await manual(29, 1, 0)
    await manual(30, 1, 1, true)
    await manual(59, 2, 1)
    await manual(60, 2, 2, true)
    await manual(90, 3, 2, true)
    for (let i = 0; i < 4; i++) await manual(90 + i * 30, 4, 3 + i)
    await manual(210, 4, 6)
    for (let i = 0; i < 6; i++) await manual(210 + i * 30, 5 + i, 7 + i)
    await manual(390, 11, 12)
    fixture.db.prepare('UPDATE users SET admin_granted=1 WHERE id=?').run(fixture.alice)
    await manual(390, 1, 13, true)
    await manual(394, 1, 13, true)
    await manual(395, 1, 14, true)
    await manual(1469, 11, 14)
    await manual(1470, 11, 15)
    Date.now = () => at + 7 * 86400_000
    await get('snapshot=1&since=' + expired)
    assert.equal(upstream.length, 15)
    await get('')
    await get('')
    assert.equal(upstream.length, 16)
    Date.now = () => at + 7 * 86400_000 + 30 * 60_000
    globalThis.fetch = async input => {
      upstream.push(String(input))
      return Response.json({}, { status: 429 })
    }
    const failed = await get('force=1&since=' + expired)
    assert.equal(failed.status, 502)
    assert.match((await failed.json()).error, /429/)
    const synced = await get('force=1&since=' + expired)
    assert.equal(synced.status, 200)
    assert.equal((await synced.json()).updatedAt, at)
    assert.equal((await get('force=1&since=' + at)).status, 204)
    assert.equal(upstream.length, 17)
    assert(upstream.every(url => url === 'https://api.bgm.tv/calendar'))
    console.log('PASS calendar: rolling account/IP/global quotas, admin cooldown, seven-day expiry, fallback')
  } finally {
    Date.now = clock
    globalThis.fetch = blockedFetch
  }
  assert.equal(fixture.metrics.modelCalls, 0)
  assert.equal(fixture.metrics.externalRequests, 0)
  console.log('PASS calendar today: 7 synthetic days, 0 model calls, 0 external fetches')
} finally {
  await fixture.close()
  rmSync(profile, { recursive: true, force: true })
}
