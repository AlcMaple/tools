import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomBytes, scryptSync } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { externalWatchResolver, externalWatchUrl } from '../shared/external-watch'
import type { CalendarWeekday } from '../server/bgm/calendar'
import { createAgentUiFixture, fixtureBrowserEnv } from './agent-ui-fixture'

const infer = (links: Record<string, string>, episode: number): string | null => externalWatchResolver(links)(episode)?.url ?? null
assert.equal(infer({ 1: 'https://example.test/play/001' }, 12), 'https://example.test/play/012')
assert.equal(infer({ 1: 'https://example.test/1/1' }, 2), null, 'AMBIGUOUS_SINGLE_SAMPLE_MUST_NOT_GUESS')
assert.equal(infer({ 1: 'https://example.test/1/1', 2: 'https://example.test/1/2', 3: 'https://example.test/1/3' }, 12), 'https://example.test/1/12')
assert.equal(infer({ 1: 'https://example.test/ep101', 2: 'https://example.test/ep104', 3: 'https://example.test/ep107' }, 4), 'https://example.test/ep110')
assert.equal(infer({ 1: 'https://example.test/1', 2: 'https://example.test/2', 3: 'https://example.test/6' }, 4), null, 'INCONSISTENT_SAMPLES_MUST_STOP_INFERENCE')
assert.equal(infer({ 1: 'https://example.test/a', 2: 'https://example.test/b' }, 3), null)
assert.equal(infer({ 1: 'https://example.test/01', 2: 'https://example.test/02', 3: '' }, 3), null, 'INTENTIONALLY_EMPTY_EPISODE_MUST_STAY_EMPTY')
assert.equal(infer({ 1: 'https://example.test/01', 2: 'https://example.test/02', 3: 'https://other.test/special' }, 3), 'https://other.test/special')
assert.equal(infer({ 3: 'https://example.test/03' }, 2), null)
assert.equal(externalWatchUrl('javascript:alert(1)'), '')
assert.equal(externalWatchUrl('https://user:password@example.test/'), '')
assert.equal(externalWatchUrl('https://example.test/\r\nLocation: https://other.test'), '')
console.log('PASS inference, padding, offsets, ambiguity, conflicting samples, explicit overrides and URL safety')

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const webRoot = fileURLToPath(new URL('../', import.meta.url))
const fixture = await createAgentUiFixture()
process.env.FEEDBACK_ADMIN_USER_IDS = String(fixture.alice)
fixture.db.prepare('INSERT INTO tracks(user_id, bgm_id, title, title_cn, status, episode, total_episodes, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  .run(fixture.alice, 202, 'Track fixture', '手帐独有番剧', 'plan', 0, 31, new Date().toISOString())
fixture.db.prepare('UPDATE tracks SET cover = ?, bgm_tags = ?, aliases = ?, air_date = ?, score = 8').run('/fixture.webp', '["TV"]', '["alias"]', '2023-01-01')
const password = randomBytes(18).toString('hex')
const salt = randomBytes(16)
fixture.db.prepare("UPDATE users SET pass_hash = ? WHERE username = 'ui_empty'").run(salt.toString('hex') + ':' + scryptSync(password, salt, 64).toString('hex'))
try {
  const dataDir = process.env.DATA_DIR!
  const calendarFile = join(dataDir, 'calendar-cache.json')
  const week = JSON.parse(readFileSync(calendarFile, 'utf8')) as { at: number; data: CalendarWeekday[] }
  const weeklyItem = { id: 201, name: 'Calendar fixture', name_cn: '周历独有番剧', url: '', cover: '', airDate: '2026-09-01', episodes: 24, score: 0 }
  week.data[0].items.push(weeklyItem)
  writeFileSync(calendarFile, JSON.stringify(week))
  writeFileSync(join(dataDir, 'calendar-seasons', '2024-01.json'), JSON.stringify({
    updatedAt: Date.UTC(2024, 0, 1), data: [{ id: 1, label: '星期一', items: [{ ...weeklyItem, id: 203, name: 'History fixture', name_cn: '往期独有番剧', episodes: 8 }] }],
  }))
  const archive = join(dataDir, 'external-watch-subjects.jsonlines')
  writeFileSync(archive, [101, 102, 103, 104].map(id => JSON.stringify({ id, type: 2, name: `Fixture ${id}`, name_cn: `测试 ${id}`, date: '2023-01-01', score: 8, eps: 28, tags: ['冒险'] })).join('\n'))
  const npmCli = process.env.npm_execpath
  const args = ['run', 'sync:index', '--', '--file', archive]
  const result = spawnSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, { cwd: webRoot, env: process.env, encoding: 'utf8' })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  if (process.argv.includes('--serve')) {
    console.log(JSON.stringify({ browserUrl: fixture.browserOrigin + '/__agent-test/login/alice', fixtureOnly: true }))
    await new Promise<void>(resolve => {
      process.once('SIGINT', resolve)
      process.once('SIGTERM', resolve)
    })
  } else {
  const login = async (name: string): Promise<string> => {
    const response = await fixture.originalFetch(`${fixture.origin}/__agent-test/login/${name}`, { redirect: 'manual' })
    return response.headers.get('set-cookie')!.split(';')[0]
  }
  const alice = await login('alice'), bob = await login('bob')
  const request = (path: string, cookie = '', init: RequestInit = {}): Promise<Response> => fixture.originalFetch(fixture.origin + path, {
    ...init, redirect: 'manual', headers: { ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) },
  })
  const get = '/api/catalog/101/external-watch'
  assert.equal((await (await request('/api/auth/me', alice)).json() as { admin: boolean }).admin, true)
  assert.equal((await (await request('/api/auth/me', bob)).json() as { admin: boolean }).admin, false)
  assert.equal((await request('/api/catalog/external-watch')).status, 401)
  assert.equal((await request(get)).status, 401)
  assert.equal((await request(get, bob)).status, 403)
  assert.equal((await request('/api/catalog/201/external-watch', bob)).status, 403)
  assert.equal((await request('/api/catalog/203/external-watch', alice)).status, 404)
  assert.equal((await request('/api/catalog/203/external-watch?season=invalid', alice)).status, 400)
  const initial = await (await request(get, alice)).json() as { revision: string; total: number; links: Record<string, string> }
  assert.equal(initial.revision, '')
  const put = (cookie: string, value: unknown): Promise<Response> => request(get, cookie, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })
  const config = { revision: initial.revision, total: 1000, links: { 1: 'https://example.test/show/001', 2: 'https://example.test/show/002', 3: 'https://example.test/show/003' } }
  assert.equal((await put(bob, config)).status, 403)
  assert.equal((await put(alice, { ...config, links: { 1: 'javascript:alert(1)' } })).status, 400)
  assert.equal((await put(alice, { ...config, total: 1 })).status, 400)
  const savedResponse = await put(alice, config)
  assert.equal(savedResponse.status, 200)
  const saved = await savedResponse.json() as typeof config
  assert.deepEqual(await (await request('/api/catalog/external-watch', bob)).json(), { ids: [101] })
  assert.equal((await request('/api/catalog/101/external-watch/1')).status, 401)
  const explicit = await request('/api/catalog/101/external-watch/12', bob)
  assert.equal(explicit.status, 302)
  assert.equal(explicit.headers.get('location'), 'https://example.test/show/012')
  assert.equal(explicit.headers.get('cache-control'), 'no-store')
  assert.equal((await request('/api/catalog/101/external-watch/current', alice)).headers.get('location'), 'https://example.test/show/007')
  assert.equal((await request('/api/catalog/101/external-watch/current', bob)).headers.get('location'), 'https://example.test/show/001')
  assert.equal((await request('/api/catalog/101/external-watch/1001', bob)).status, 404)
  assert.equal((await request('/api/catalog/nope/external-watch/current', bob)).status, 400)
  assert.equal((await put(alice, config)).status, 409, 'STALE_EDITOR_MUST_NOT_OVERWRITE')
  const revised = await put(alice, { ...saved, links: { 1: 'https://example.test/show/101', 2: 'https://example.test/show/103', 3: 'https://example.test/show/105', 4: '', 6: 'https://example.test/show/111' } })
  assert.equal(revised.status, 200)
  const missing = await request(get + '/4', bob)
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('referrer-policy'), 'no-referrer')
  const missingPage = await missing.text()
  const choices = (page: string): string[] => [...page.matchAll(/href="\/api\/catalog\/101\/external-watch\/(\d+)"/g)].map(match => match[1])
  assert.deepEqual(choices(missingPage), ['3', '6'], 'missing episode must offer the nearest explicitly configured episodes')
  assert.match(missingPage, /href="\/#\/anime"/)
  assert.match(missingPage, /href="\/#\/tracks"/)
  assert.doesNotMatch(missingPage, /调整集数|https:\/\/example\.test/)
  assert.equal((await request(get + '/6', bob)).headers.get('location'), 'https://example.test/show/111')
  assert.equal((await request('/api/catalog/101/external-watch/7', bob)).headers.get('location'), 'https://example.test/show/113', 'SAVED_EXAMPLES_MUST_RECALCULATE_LATER_EPISODES')
  const after = await revised.json() as typeof config
  const overridden = await put(alice, { ...after, links: { ...after.links, 4: 'https://example.test/special' } })
  assert.equal(overridden.status, 200)
  assert.equal((await request('/api/catalog/101/external-watch/4', bob)).headers.get('location'), 'https://example.test/special')
  assert.equal((await request('/api/catalog/101/external-watch/7', bob)).status, 404, 'IRREGULAR_OVERRIDE_MUST_NOT_CREATE_WRONG_GUESSES')
  assert.equal((await put(alice, { ...await overridden.json() as typeof config, links: {} })).status, 200)
  const unconfigured = await request(get + '/4', bob)
  assert.equal(unconfigured.status, 404)
  assert.deepEqual(choices(await unconfigured.text()), [])
  assert.deepEqual(await (await request('/api/catalog/external-watch', bob)).json(), { ids: [] })
  assert.equal((fixture.db.prepare('SELECT episode FROM tracks WHERE user_id = ? AND bgm_id = ?').get(fixture.alice, 101) as { episode: number }).episode, 7)
  assert.equal(fixture.metrics.externalRequests, 0, 'CONFIGURATION_AND_REDIRECT_MUST_NOT_FETCH_EXTERNAL_SITES')
  console.log('PASS authorization, isolated saves, revision conflicts, progress redirects, missing episodes and deletion')
  const profile = join(process.env.DATA_DIR!, 'external-watch-browser-profile')
  mkdirSync(profile)
  const electron = createRequire(import.meta.url)('electron') as string
  const runner = fileURLToPath(new URL('./external-watch-browser.cjs', import.meta.url))
  const child = spawn(electron, [runner, profile], { env: { ...fixtureBrowserEnv(fixture.browserOrigin), EXTERNAL_WATCH_FIXTURE_PASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk.toString(); process.stdout.write(chunk) })
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  const timer = setTimeout(() => child.kill('SIGTERM'), 90_000)
  const exit = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve) }).finally(() => clearTimeout(timer))
  assert.equal(exit, 0, `EXTERNAL_WATCH_BROWSER_EXIT: ${exit}`)
  assert(output.includes('EXTERNAL_WATCH_BROWSER_COMPLETE'))
  assert.equal(fixture.metrics.externalRequests, 0)
  console.log('EXTERNAL_WATCH_COMPLETE')
  }
} finally { await fixture.close() }
