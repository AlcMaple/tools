import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomBytes, scryptSync } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWatchPreview, externalWatchResolver, externalWatchUrl } from '../shared/external-watch'
import type { CalendarWeekday } from '../server/bgm/calendar'
import { createAgentUiFixture, fixtureBrowserEnv } from './agent-ui-fixture'
import type { CatalogDetails, CatalogResult } from '../src/api'

const infer = (links: Record<string, string>, episode: number): string | null => externalWatchResolver(links)(episode)?.url ?? null
const watch = (id: number) => `https://v2.example.test:8080/watch?v=${id}`
const split = { 1: watch(25337), 2: watch(25336), 6: watch(90534) }
assert.deepEqual([3, 4, 5, 7].map(n => infer(split, n)), [25335, 25334, 25333, 90535].map(watch))
assert.equal(infer({ 1: watch(25337) }, 2), watch(25338))
assert.equal(infer({ 1: 'https://example.test/watch?ep=1' }, 2), 'https://example.test/watch?ep=2')
assert.equal(infer({ 1: 'https://example.test/play/123?candidate=4' }, 2), null)
assert.equal(infer({ 1: 'https://example.test/%23/009?ts=1700000000' }, 2), 'https://example.test/%23/010?ts=1700000000')
assert.equal(infer({ 1: 'https://example.test/watch?note=x?ep=1' }, 2), null)
assert.equal(infer({ 1: watch(100), 5: watch(108) }, 3), watch(104))
assert.equal(infer({ 1: watch(100), 2: watch(97) }, 3), watch(94))
const batches = { 1: watch(100), 2: watch(101), 6: watch(800), 7: watch(798), 11: watch(3000), 12: watch(3005) }
const previewEdits = createWatchPreview()
let draft: Record<string, string> = {}
for (const key of [11, 2, 12, 6, 1, 7] as const) {
  draft = { ...draft, [key]: batches[key] }
  previewEdits(draft)
}
for (const edit of [draft, { ...draft, 6: 'https://' }, { ...draft, 6: watch(820) }, { ...draft, 6: '' }, {}, split]) {
  const edited = previewEdits(edit)
  const fresh = externalWatchResolver(edit)
  for (let n = 1; n <= 14; n++) assert.deepEqual(edited(n), fresh(n))
}
for (const samples of [batches, Object.fromEntries(Object.entries(batches).reverse())]) {
  assert.deepEqual([5, 8, 10, 13].map(n => infer(samples, n)), [104, 796, 792, 3010].map(watch))
}
for (const middle of [watch(500), 'https://', 'https://other.test/009']) {
  const changed = { ...batches, 6: middle }
  assert.equal(infer(changed, 5), watch(104))
  assert.equal(infer(changed, 13), watch(3010))
}
assert.equal(infer({ ...split, 6: 'https://other.test/009' }, 7), 'https://other.test/010')
for (const tail of ['?token=123', '?timestamp=1700000000', '/123?sig=abc', '/%23', '/1700000000', '/token/123', '?year=2026', '/1080p']) {
  assert.equal(infer({ 1: 'https://v2.example.test:8080' + tail }, 2), null, tail)
}
assert.equal(infer({ 1: 'https://example.test/play/001' }, 12), 'https://example.test/play/012')
assert.equal(infer({ 1: 'https://example.test/1/1' }, 2), null, 'AMBIGUOUS_SINGLE_SAMPLE_MUST_NOT_GUESS')
assert.equal(infer({ 1: 'https://example.test/1/1', 2: 'https://example.test/1/2', 3: 'https://example.test/1/3' }, 12), 'https://example.test/1/12')
assert.equal(infer({ 1: 'https://example.test/ep101', 2: 'https://example.test/ep104', 3: 'https://example.test/ep107' }, 4), 'https://example.test/ep110')
assert.equal(infer({ 1: 'https://example.test/1', 2: 'https://example.test/2', 3: 'https://example.test/6' }, 4), 'https://example.test/7', 'NEW_SEGMENT_STARTS_AT_CONFLICT')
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
const missingPage = '<div id="colunmNotice"><div class="message"><h2>呜咕，出错了</h2><p class="text">数据库中没有查询您所指定的条目</p></div></div>'
const subjectPage = '<h1 class="nameSingle"><a href="/subject/101">公开条目</a></h1>'
let pageResponse = { html: subjectPage, status: 200 }
let checks = 0
const fixtureFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  if (!/^https:\/\/bgm\.tv\/subject\/(101|74467)$/.test(String(input))) return fixtureFetch(input, init)
  checks++
  if (pageResponse.status === 0) throw new DOMException('fixture timeout', 'TimeoutError')
  return new Response(pageResponse.html, { status: pageResponse.status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
}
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
  writeFileSync(archive, [101, 102, 103, 104, 74467, 74468].map(id => JSON.stringify({ id, type: 2, name: `Fixture ${id}`, name_cn: `测试 ${id}`, nsfw: id === 74468, date: '2023-01-01', score: 8, tags: ['冒险'] })).join('\n'))
  const episodeFile = join(dataDir, 'external-watch-episodes.jsonlines')
  writeFileSync(episodeFile, [101, 74467, 74468].flatMap(subject_id => Array.from({ length: 12 }, (_, i) => JSON.stringify({ subject_id, type: 0, sort: i + 1 }))).join('\n'))
  const npmCli = process.env.npm_execpath
  const args = ['run', 'sync:index', '--', '--file', archive, '--episode-file', episodeFile]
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
  const details = async (id: number): Promise<number> => ((await (await request(`/api/catalog/${id}/details`, alice)).json()) as CatalogDetails).item.eps
  const filtered = async (): Promise<number[]> => ((await (await request('/api/catalog?maxEps=13', alice)).json()) as CatalogResult).items.map(i => i.bgmId)
  // 模拟升级前已有的 15 集外链，保留旧 revision，用户无需重新保存
  fixture.db.prepare('INSERT INTO catalog_external_watch (bgm_id,revision,total,links,active) VALUES (?, ?, ?, ?, ?)').run(74467, 'legacy', 15, '{"1":"https://example.test/01"}', 1)
  assert((await filtered()).includes(74467))
  const restricted = '/api/catalog/74468/external-watch'
  assert.equal((await request('/api/catalog/74468/details')).status, 404)
  assert.equal((await request(restricted, bob)).status, 403)
  const blank = await request(restricted, alice)
  assert.equal(blank.status, 200)
  assert.deepEqual((await blank.json()).links, {})
  const firstSave = { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: '', total: 12, links: { 1: watch(123) } }) }
  assert.equal((await request(restricted, bob, firstSave)).status, 403)
  assert.equal((await request(restricted, alice, firstSave)).status, 200)
  assert.equal((await (await request(restricted, alice)).json()).links[1], watch(123))
  assert.equal((await request(restricted + '/1', bob)).status, 404)
  assert.equal((await request('/api/catalog/74468/downloads', alice)).status, 404)
  console.log('PASS restricted watch: empty editor, first save, reopen, access isolation')
  fixture.db.prepare('DELETE FROM catalog_external_watch WHERE bgm_id=74468').run()
  assert.equal(checks, 0)
  pageResponse = { html: missingPage, status: 200 }
  assert.deepEqual(await Promise.all([details(74467), details(74467)]), [15, 15])
  assert.equal(checks, 1)
  assert(!(await filtered()).includes(74467))
  const legacyPath = '/api/catalog/74467/external-watch'
  const editLegacy = async (total: number) => {
    const current = await (await request(legacyPath, alice)).json()
    return (await request(legacyPath, alice, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, total, catalogEpisodes: 99, missing: true }),
    })).json()
  }
  assert.equal((await editLegacy(11)).catalogEpisodes, 11)
  assert((await filtered()).includes(74467))
  pageResponse = { html: subjectPage, status: 200 }
  assert.equal((await editLegacy(15)).catalogEpisodes, 12)
  assert.equal(await details(74467), 12)
  for (const [status, html] of [[200, '<h1>请登录</h1>'], [403, missingPage], [429, missingPage], [503, missingPage], [404, '<p>proxy not found</p>'], [0, '']] as const) {
    fixture.db.prepare('UPDATE catalog_watch_page_check SET checked_at = 0 WHERE bgm_id = 74467').run()
    pageResponse = { status, html }
    const result = await editLegacy(15)
    assert.equal(result.total, 15)
    assert.equal(result.catalogEpisodes, 12)
    assert.match(result.episodeWarning, /核验失败/)
    const before = checks
    assert.equal(await details(74467), 12)
    assert.equal(checks, before)
  }
  // 其余旧用例断言仅 101 配置了可跳转的链接
  const legacy = await (await request(legacyPath, alice)).json()
  await request(legacyPath, alice, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...legacy, links: {} }) })
  pageResponse = { html: subjectPage, status: 200 }
  console.log('PASS legacy 12→15, visible-only checks, cached filters, restored online entry, login page and HTTP errors')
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
  assert.equal(await details(101), 12)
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
  const revised = await put(alice, { ...saved, links: { 1: 'https://example.test/show/101', 2: 'https://example.test/show/103', 3: 'https://example.test/show/105', 4: '' } })
  assert.equal(revised.status, 200)
  assert.equal((await request('/api/catalog/101/external-watch/4', bob)).status, 404)
  assert.equal((await request('/api/catalog/101/external-watch/7', bob)).headers.get('location'), 'https://example.test/show/113', 'SAVED_EXAMPLES_MUST_RECALCULATE_LATER_EPISODES')
  const after = await revised.json() as typeof config
  const segmented = await put(alice, { ...after, links: { ...split, 4: '' } })
  assert.equal(segmented.status, 200)
  const reopened = await (await request(get, alice)).json() as typeof initial
  assert.deepEqual(reopened.links, { ...split, 4: '' })
  const preview = externalWatchResolver(reopened.links)
  for (const n of [1, 3, 4, 6, 7]) {
    assert.equal(preview(n)?.kind, n === 4 ? undefined : n === 1 || n === 6 ? 'manual' : 'inferred')
    assert.equal((await request('/api/catalog/101/external-watch/' + n, bob)).headers.get('location'), preview(n)?.url ?? null)
  }
  const overridden = await put(alice, { ...reopened, links: { ...after.links, 4: 'https://example.test/special' } })
  assert.equal(overridden.status, 200)
  assert.equal((await request('/api/catalog/101/external-watch/4', bob)).headers.get('location'), 'https://example.test/special')
  assert.equal((await request('/api/catalog/101/external-watch/7', bob)).status, 404, 'IRREGULAR_OVERRIDE_MUST_NOT_CREATE_WRONG_GUESSES')
  assert.equal((await put(alice, { ...await overridden.json() as typeof config, links: {} })).status, 200)
  assert.deepEqual(await (await request('/api/catalog/external-watch', bob)).json(), { ids: [] })
  assert.equal((fixture.db.prepare('SELECT episode FROM tracks WHERE user_id = ? AND bgm_id = ?').get(fixture.alice, 101) as { episode: number }).episode, 7)
  assert.equal(fixture.metrics.externalRequests, 0, 'CONFIGURATION_AND_REDIRECT_MUST_NOT_FETCH_EXTERNAL_SITES')
  console.log('PASS authorization, isolated saves, revision conflicts, progress redirects, missing episodes and deletion')
  const profile = join(process.env.DATA_DIR!, 'external-watch-browser-profile')
  pageResponse = { html: missingPage, status: 200 }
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
