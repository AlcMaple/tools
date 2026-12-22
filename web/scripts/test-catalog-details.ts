import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { Agent, MockAgent } from 'undici'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { createAgentUiFixture } from './agent-ui-fixture'

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const limitCoverUpdates = process.argv.includes('--limit-cover-updates')
process.env.CATALOG_COVER_DAILY_LIMIT = limitCoverUpdates ? '31' : ''
const webRoot = fileURLToPath(new URL('../', import.meta.url))
const fixture = await createAgentUiFixture()
// 用户明确加番后的既有元数据补全也只读合成响应，浏览简介本身不应走到这里
const blockedFetch = globalThis.fetch
let syntheticSubjectReads = 0
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.hostname === 'api.bgm.tv' && /^\/v0\/subjects\/(101|102|103|104|810[1-6])$/.test(url.pathname)) {
    syntheticSubjectReads++
    return new Response(JSON.stringify({ id: Number(url.pathname.split('/').pop()), name: '合成作品', name_cn: '合成作品', images: {}, tags: [{ name: '冒险' }], infobox: [{ key: '别名', value: '合成别名' }], date: '2023-09-29', rating: { score: 8 }, total_episodes: 28 }), { headers: { 'Content-Type': 'application/json' } })
  }
  return blockedFetch(input, init)
}
const data = process.env.DATA_DIR!
const archive = join(data, 'subject.jsonlines')
const summary = '勇者一行结束旅途后，精灵魔法使踏上理解人类的新旅程。\n\n本段为合成验收简介，不代表官方原文。<script>window.catalogInjected=1</script>'
const rows = [
  { id: 8101, name: 'Sousou no Frieren', name_cn: '葬送的芙莉莲', summary, infobox: '|别名= 芙莉莲的旅程' },
  { id: 8102, name: 'Frieren Two', name_cn: '葬送的芙莉莲 第二季', summary: '第二段合成旅程，仅用于区分作品，不能串到第一季' },
  { id: 8103, name: 'Frieren Short', name_cn: '葬送的芙莉莲 短篇', summary: '' },
  { id: 8104, name: 'Long Text', name_cn: '长简介夹具', summary: '甲'.repeat(24000) },
  { id: 321215, name: 'Glass the movie', summary: '', nsfw: true },
  { id: 360361, name: 'New Glass the movie', summary: '', nsfw: true },
  { id: 8105, name: 'Restricted', name_cn: '受限夹具', summary: 'restricted-summary', nsfw: true },
  { id: 8106, name: 'Tag Restricted', name_cn: '标签受限夹具', summary: 'tag-restricted', tags: ['R18'] },
]
const coverFixtures = Array.from({ length: 32 }, (_, i) => ({ id: 8200 + i, name: `Cover fixture ${i}` }))
writeFileSync(archive, [...rows, ...coverFixtures].map(row => JSON.stringify({ type: 2, tags: ['冒险'], score: 8, date: '2023-09-29', ...row })).join('\n'))
const npmCli = process.env.npm_execpath
const args = ['run', 'sync:index', '--', '--file', archive]
const build = spawnSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, { cwd: webRoot, env: process.env, encoding: 'utf8' })
if (build.error) throw build.error
process.stdout.write(build.stdout); process.stderr.write(build.stderr)
assert.equal(build.status, 0, 'LOCAL_ARCHIVE_BUILD')
const request = async (id: string, cookie = '') => {
  const res = await fixture.originalFetch(`${fixture.origin}/api/catalog/${id}/details`, { headers: cookie ? { cookie } : {} })
  return { status: res.status, text: await res.text(), cache: res.headers.get('cache-control') }
}
const requestCover = (path: string, cookie = '') => fixture.originalFetch(fixture.origin + path, { headers: cookie ? { cookie } : {} })
if (process.argv.includes('--serve')) {
  process.env.FEEDBACK_ADMIN_USER_IDS = String(fixture.bob)
  console.log(JSON.stringify({ browserUrl: fixture.browserOrigin, fixtureOnly: true, data }))
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void fixture.close().then(() => process.exit(0)) })
} else {
  try {
    const first = await request('8101')
    assert.equal(first.status, 200, 'PUBLIC_DETAILS_MUST_EXIST')
    assert.equal(first.cache, 'no-store')
    const detail = JSON.parse(first.text)
    assert.equal(detail.summary, summary)
    assert.equal(detail.summaryStatus, 'available')
    assert.deepEqual(detail.aliases, ['芙莉莲的旅程'])
    assert.equal(detail.item.bgmId, 8101)
    assert(!first.text.includes('goodEpisodeNotes') && !first.text.includes('edited'))
    assert.equal(JSON.parse((await request('8102')).text).summary, rows[1].summary)
    assert.equal(JSON.parse((await request('8103')).text).summaryStatus, 'empty')
    assert.equal(JSON.parse((await request('8104')).text).summary.length, 20000)
    console.log('PASS archive import, per-ID summary/aliases, empty and bounded text, no private material')
    for (const id of ['8105', '8106', '999999']) assert.equal((await request(id)).status, 404, 'GUEST_VISIBILITY_MUST_MATCH_CATALOG')
    for (const id of ['0', '-1', '1.2', 'bad']) assert.equal((await request(id)).status, 400)
    const login = async (name: string) => (await fixture.originalFetch(fixture.origin + '/__agent-test/login/' + name, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]
    const [member, cookie, otherAdmin] = await Promise.all(['alice', 'bob', 'empty'].map(login))
    const secondAdmin = (fixture.db.prepare("SELECT id FROM users WHERE username='ui_empty'").get() as { id: number }).id
    fixture.db.prepare('UPDATE users SET admin_granted=1 WHERE id IN (?,?)').run(fixture.bob, secondAdmin)
    const browse = (path: string, cookie = '', init: RequestInit = {}) => fixture.originalFetch(fixture.origin + path, { ...init, headers: { ...init.headers, cookie } })
    const grant = (actor: string, granted: boolean) => browse('/api/auth/admins', actor, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedOwner: fixture.bob, changes: [{ id: fixture.alice, restrictedCatalog: granted }] }),
    })
    const ids = async (path: string, viewer: string, key = 'items') =>
      ((await (await browse(path, viewer)).json())[key] as { bgmId: number }[]).map(item => item.bgmId)
    const restrictedSearch = '/api/search?q=' + encodeURIComponent('受限夹具')
    const restrictedList = '/api/catalog?around=%5B8105%5D'
    assert.equal((await request('8105', member)).status, 404)
    assert(!(await ids(restrictedSearch, member, 'data')).includes(8105))
    assert(!(await ids(restrictedList, member)).includes(8105))
    assert.equal((await browse('/api/catalog/8105/related', member)).status, 404)
    assert.equal((await browse('/api/catalog/8105/downloads', member)).status, 404)
    assert.equal((await grant(member, true)).status, 403)
    assert.equal((await grant(cookie, true)).status, 200)
    assert.equal((await request('8105', member)).status, 200)
    assert((await ids(restrictedSearch, member, 'data')).includes(8105))
    assert((await ids(restrictedList, member)).includes(8105))
    assert.equal((await browse('/api/catalog/8105/related', member)).status, 200)
    assert.equal((await browse('/api/catalog/8105/downloads', member)).status, 404, '受限浏览权限不开放下载')
    assert.equal((await browse('/api/catalog?missingCovers=1', member)).status, 403)
    assert.equal((await browse('/api/catalog?missingCovers=1')).status, 403)
    assert.equal((await request('8105', cookie)).status, 200)
    assert.equal((await request('8105')).status, 404, 'GUEST_AFTER_AUTH_MUST_NOT_INHERIT_PRIVATE_VISIBILITY')
    const catalog = await fixture.originalFetch(fixture.origin + '/api/catalog')
    const list = await catalog.json() as { items: object[] }
    assert(list.items.every(item => !('summary' in item) && !('aliases' in item)))
    assert.equal(syntheticSubjectReads, 0, 'DETAIL_READ_MUST_NOT_FETCH_SUBJECT')
    const { saveCatalogCover, saveCatalogText } = await import('../server/bgm/catalog')
    saveCatalogText(8101, { nameCn: '管理员更正片名', tags: ['奇幻'] }, fixture.bob)
    const edited = JSON.parse((await request('8101')).text)
    assert.equal(edited.item.nameCn, '管理员更正片名')
    assert.deepEqual(edited.item.tags, ['奇幻'])
    saveCatalogText(8101, { nameCn: null, tags: null }, fixture.bob)
    console.log('PASS visibility, invalid IDs, authenticated/guest separation, overrides and lean list payload')

    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhioAAAAASUVORK5CYII=', 'base64')
    const proxyPath = '/r/400/pic/cover/l/cache-integrity.png'
    const diskPath = join(data, 'bgm-cover-cache', createHash('sha1').update(proxyPath).digest('hex') + '.png')
    writeFileSync(diskPath, image.subarray(0, 12))
    const priorFetch = globalThis.fetch
    let upstreamReads = 0
    globalThis.fetch = async (input, init) => {
      if (String(input) !== 'https://lain.bgm.tv' + proxyPath) return priorFetch(input, init)
      upstreamReads++
      return new Response(image, { headers: { 'Content-Type': 'image/png' } })
    }
    try {
      const proxy = () => requestCover('/api/cover' + proxyPath)
      for (const response of await Promise.all([proxy(), proxy()])) {
        assert.equal(response.status, 200)
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), image)
      }
      assert.deepEqual(readFileSync(diskPath), image)
      assert.equal((await proxy()).status, 200)
      assert.equal(upstreamReads, 1)
      console.log('PASS truncated proxy file, concurrent repair and subsequent disk hit')
    } finally { globalThis.fetch = priorFetch }
    // 旧外链的域名解析和下载全部隔离，真实账号权限仍走整条 Hono 链路
    const upstream = new MockAgent()
    upstream.disableNetConnect()
    const pool = upstream.get('https://93.184.216.34')
    const original = Agent.prototype.dispatch
    let downloads = 0
    const dispatch = mock.method(Agent.prototype, 'dispatch', function (this: Agent, ...args: Parameters<Agent['dispatch']>) {
      if (String(args[0].origin) !== 'https://93.184.216.34') return original.apply(this, args)
      downloads++
      return pool.dispatch(...args)
    })
    const glassPaths: string[] = []
    try {
      for (const id of [321215, 360361]) {
        const url = 'https://93.184.216.34/poster/' + id + '.png'
        pool.intercept({ path: '/poster/' + id + '.png' }).reply(200, image)
        fixture.db.prepare('INSERT INTO catalog_override(bgm_id,cover_url,updated_at) VALUES(?,?,?)').run(id, url, Date.now())
        const path = JSON.parse((await request(String(id), member)).text).item.cover as string
        assert(path.startsWith('/api/catalog/' + id + '/cover-file?v='))
        glassPaths.push(path)
        assert.equal((await requestCover(path)).status, 404)
        for (const response of await Promise.all([requestCover(path, member), requestCover(path, cookie)])) {
          assert.equal(response.status, 200)
          assert.match(response.headers.get('cache-control') ?? '', /no-store/)
          assert.deepEqual(Buffer.from(await response.arrayBuffer()), image)
        }
      }
      assert.equal(downloads, 2)
      console.log('PASS Glass the movie + New Glass the movie: legacy URLs, private proxy, grant/admin, anonymous denial')
    } finally {
      dispatch.mock.restore()
      await upstream.close()
    }
    const diagnostic = (cover: string) => browse('/api/catalog/performance', member, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cover }),
    })
    assert.equal((await diagnostic('file:321215:card:decode:200:http:0')).status, 204)
    assert.equal((await diagnostic('file:321215:card:decode:200:http:0')).status, 204)
    assert.equal((await diagnostic('https://example.test/?secret=invalid')).status, 400)
    const cover = new File([image], 'cover.png', { type: 'image/png' })
    const upload = (id: number, viewer: string, bytes = image) => {
      const boundary = 'catalog-fixture-cover'
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cover.png"\r\nContent-Type: image/png\r\n\r\n`),
        bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
      ])
      return browse(`/api/catalog/${id}/cover`, viewer, { method: 'POST', body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } })
    }
    const missingPath = '/api/catalog?missingCovers=1&limit=96'
    assert((await ids(missingPath, cookie)).includes(8101))
    fixture.db.prepare("INSERT INTO anime_cover VALUES(8102,'/pic/fixture.jpg','ok',?)").run(Date.now())
    fixture.db.prepare("INSERT INTO catalog_override(bgm_id,cover_url,updated_at) VALUES(8103,'https://example.test/…',?)").run(Date.now())
    const byStatus = await ids(missingPath, cookie)
    assert(!byStatus.includes(8102) && byStatus.includes(8103) && byStatus.includes(8106))
    for (const id of [8101, 8105, 8106]) await saveCatalogCover(id, cover, fixture.bob)
    assert(!(await ids(missingPath, cookie)).includes(8101))
    assert(!(await ids(missingPath, cookie)).includes(8106))
    const publicCover = JSON.parse((await request('8101')).text).item.cover as string
    assert.equal(JSON.parse((await request('8101', cookie)).text).item.cover, publicCover)
    for (const viewer of ['', cookie]) {
      const response = await requestCover(publicCover, viewer)
      assert.equal(response.status, 200)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), image)
    }
    const restrictedCovers = []
    for (const id of ['8105', '8106']) {
      const path = JSON.parse((await request(id, cookie)).text).item.cover as string
      const editedAt = fixture.db.prepare('SELECT updated_at FROM catalog_override WHERE bgm_id = ?').get(Number(id)) as { updated_at: number }
      assert.notEqual(path, `/api/catalog/${id}/cover-file?v=${editedAt.updated_at}`, 'RESTRICTED_COVERS_MUST_LEAVE_OLD_BROWSER_CACHE')
      const response = await requestCover(path, cookie)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), image)
      assert.equal((await requestCover(path)).status, 404)
      assert.equal((await requestCover(path, member)).status, 200)
      restrictedCovers.push(path)
    }
    assert.equal((await grant(cookie, false)).status, 200)
    assert.equal((await request('8105', member)).status, 404)
    assert(!(await ids(restrictedSearch, member, 'data')).includes(8105))
    assert.equal((await requestCover(restrictedCovers[0], member)).status, 404)
    for (const path of glassPaths) assert.equal((await requestCover(path, member)).status, 404)
    assert.equal((await request('8105', cookie)).status, 200)

    const invalid = Buffer.from('not a picture')
    assert.equal((await upload(8200, otherAdmin, invalid)).status, 400)
    assert.equal((await upload(8200, member)).status, 403)
    for (const { id } of coverFixtures.slice(0, 30)) assert.equal((await upload(id, otherAdmin)).status, 200)
    const lastTwo = await Promise.all([8230, 8231].map(id => upload(id, otherAdmin)))
    assert.deepEqual(lastTwo.map(r => r.status).sort(), limitCoverUpdates ? [200, 429] : [200, 200])
    assert.equal((await upload(8200, otherAdmin)).status, 200)
    assert.equal((await browse('/api/catalog/8200/cover', otherAdmin, { method: 'DELETE' })).status, 200)
    assert((await ids(missingPath, cookie)).includes(8200))
    if (limitCoverUpdates) {
      const refused = lastTwo.find(r => r.status === 429)!
      assert.equal((await refused.json()).code, 'CATALOG_COVER_DAILY_LIMIT')
      const nextId = 8230 + lastTwo.indexOf(refused)
      assert.equal((await requestCover(`/api/catalog/${nextId}/cover-file`, otherAdmin)).status, 404)
      const urlDenied = await browse(`/api/catalog/${nextId}/cover`, otherAdmin, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://example.test/cover.png' }),
      })
      assert.equal(urlDenied.status, 429)
      assert.equal((await upload(nextId, cookie)).status, 200)
      assert.equal((await browse(`/api/catalog/${nextId}/cover`, otherAdmin, { method: 'DELETE' })).status, 429)
      assert.equal((await requestCover(`/api/catalog/${nextId}/cover-file`, cookie)).status, 200)
      fixture.db.prepare('UPDATE catalog_cover_updates SET day=day-1').run()
      assert.equal((await upload(nextId, otherAdmin)).status, 200)
      console.log('PASS configured limit of 31, concurrent updates, independent quotas and Beijing-day rollover')
    } else {
      const saved = await requestCover('/api/catalog/8231/cover-file', otherAdmin)
      assert.equal(saved.status, 200)
      assert.deepEqual(Buffer.from(await saved.arrayBuffer()), image)
      assert.equal((await upload(8102, cookie)).status, 200)
      assert.equal((await browse('/api/catalog/8102/cover', otherAdmin, { method: 'DELETE' })).status, 200)
      assert.equal((await requestCover('/api/catalog/8102/cover-file')).status, 404)
      console.log('PASS unlimited cover updates, including concurrent 31st and 32nd uploads')
    }
    const index = new Database(join(data, 'bgm_index.db'))
    index.exec('ALTER TABLE anime DROP COLUMN summary'); index.close()
    assert.equal(JSON.parse((await request('8101')).text).summaryStatus, 'unavailable', 'LEGACY_SCHEMA_MUST_NOT_PRETEND_EMPTY')
    assert.equal((await request('8105')).status, 404)
    const missing = new Database(join(data, 'bgm_index.db')); missing.exec('DROP TABLE anime'); missing.close()
    assert.equal(JSON.parse((await request('8101')).text).code, 'CATALOG_NOT_READY')
    for (const path of [publicCover, ...restrictedCovers]) assert.equal((await requestCover(path)).status, 404)
    assert.equal((await requestCover(restrictedCovers[0], cookie)).status, 200)
    assert.equal(fixture.metrics.externalRequests, 0)
    assert.equal(fixture.metrics.modelCalls, 0)
    console.log('PASS legacy schema and unready index; zero external/model requests')
    console.log('PASS catalog cover sharing, restricted cover cache policy and guest access with missing index')
    console.log('CATALOG_DETAILS_COMPLETE')
  } finally { await fixture.close() }
}
