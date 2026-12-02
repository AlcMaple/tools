import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { createAgentUiFixture } from './agent-ui-fixture'
import { isSharedAnimeId, type SharedAnimeFields } from '../shared/shared-anime'
import type { AnimeHit, CatalogDetails, CatalogResult, Track } from '../src/api'

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
fixture.db.prepare('UPDATE tracks SET cover = ?, air_date = ?, score = 8, bgm_tags = ?, aliases = ? WHERE bgm_id > 0')
  .run('/fixture.webp', '2020-01-01', '["TV"]', '["fixture"]')
const adminId = (fixture.db.prepare("SELECT id FROM users WHERE username = 'ui_empty'").get() as { id: number }).id
process.env.FEEDBACK_ADMIN_USER_IDS = String(adminId)
const login = async (name: string): Promise<string> => {
  const response = await fixture.originalFetch(`${fixture.origin}/__agent-test/login/${name}`, { redirect: 'manual' })
  return response.headers.get('set-cookie')!.split(';')[0]
}
const alice = await login('alice'), bob = await login('bob'), admin = await login('empty')
const request = (path: string, cookie = '', method = 'GET', body?: unknown): Promise<Response> => fixture.originalFetch(fixture.origin + path, {
  method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
})
const read = async <T>(response: Promise<Response>, status = 200): Promise<T> => {
  const result = await response
  const value: unknown = await result.json()
  assert.equal(result.status, status, JSON.stringify(value))
  return value as T
}

const fields: SharedAnimeFields = { title: '星河信笺', originalTitle: 'Letter from the Stars', aliases: ['星光邮局'], summary: '一部关于星际邮差的短篇动画',
  date: '1985-04-03', endDate: '1985-07-01', episodes: 12, tags: ['科幻', '短篇'] }
const privateId = -4101
const track = (id: number): string => `/api/tracks/${id}`
const createPrivate = (id: number, cookie: string, title: string): Promise<Track> => read(request(track(id), cookie, 'PUT', {
  title, episode: 4, totalEpisodes: 12, status: 'watching', userTags: ['私人标签'], favorite: 4,
}))
const search = (query: string, cookie = ''): Promise<{ data: AnimeHit[]; ready: boolean }> =>
  read(request('/api/search?q=' + encodeURIComponent(query), cookie))

try {
  const privateTrack = await createPrivate(privateId, alice, '私下记的番名')
  assert.equal(privateTrack.episode, 4)
  assert.equal((await search(privateTrack.title)).data.length, 0)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhioAAAAASUVORK5CYII=', 'base64')
  const boundary = 'shared-anime-cover-fixture'
  const upload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="private.png"\r\nContent-Type: image/png\r\n\r\n`),
    png, Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const cover = await fixture.originalFetch(fixture.origin + track(privateId) + '/cover', {
    method: 'POST', headers: { cookie: alice, 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body: upload,
  })
  assert.equal(cover.status, 200)

  const publish = (payload: unknown, cookie = alice): Promise<Response> => request(track(privateId) + '/publish', cookie, 'POST', payload)
  const body = { ...fields, expectedOwner: fixture.alice }
  assert.equal((await publish(body, '')).status, 401)
  assert.equal((await publish(body, bob)).status, 409)
  assert.deepEqual(await read(publish({ ...body, title: ' ', originalTitle: '' }), 400), { error: '请填写中文名或作品原名' })
  assert.equal((await publish({ ...body, summary: ' ' })).status, 400)
  const [one, two] = await Promise.all([publish(body), publish(body)])
  assert.deepEqual([one.status, two.status].sort(), [200, 201])
  const saved = await one.json() as Track
  assert.equal((await two.json() as Track).bgmId, saved.bgmId)
  const id = saved.bgmId
  assert(isSharedAnimeId(id))
  assert.deepEqual({ episode: saved.episode, tags: saved.userTags, total: saved.totalEpisodes, status: saved.status, favorite: saved.favorite },
    { episode: 4, tags: ['私人标签'], total: 12, status: 'watching', favorite: 4 })
  assert.equal(saved.cover, track(id) + '/cover-file')
  const migratedCover = await request(saved.cover, alice)
  assert.equal(migratedCover.status, 200)
  assert.deepEqual(Buffer.from(await migratedCover.arrayBuffer()), png)
  assert.equal((await request(saved.cover, bob)).status, 404)
  assert.equal((await request(track(privateId) + '/cover-file', alice)).status, 404)
  assert.ok(!(await read<{ data: Track[] }>(request('/api/tracks', alice))).data.some(item => item.bgmId === privateId))

  const catalogPath = '/api/catalog/' + id
  const publicDetail = await read<CatalogDetails>(request(catalogPath + '/details'))
  assert.deepEqual([publicDetail.summary, publicDetail.item.cover, publicDetail.item.shared?.canEdit], [fields.summary, '', false])
  assert.deepEqual(publicDetail.item.tags, fields.tags)
  assert.equal(JSON.stringify(publicDetail).includes('私人标签'), false)
  assert.equal((await search(fields.aliases[0])).data.find(hit => hit.bgmId === id)?.nameCn, fields.title)
  assert.equal((await search(fields.originalTitle)).data.find(hit => hit.bgmId === id)?.nameCn, fields.title)
  const catalog = await read<CatalogResult>(request('/api/catalog?q=' + encodeURIComponent(fields.aliases[0]) + '&year=1985&maxEps=13&finished=1&include=%5B%22%E7%A7%91%E5%B9%BB%22%5D'))
  assert.deepEqual(catalog.items.map(item => item.bgmId), [id])
  const around = await read<CatalogResult>(request('/api/catalog?around=' + encodeURIComponent(JSON.stringify([id]))))
  assert.equal(around.position?.id, id)

  const created = await read<Track>(request('/api/tracks/add', bob, 'POST', { expectedOwner: fixture.bob, bgmId: id, title: '伪造标题', titleCn: '', airDate: '', score: 9 }), 201)
  assert.deepEqual([created.titleCn, created.episode, created.status, created.cover, created.score], [fields.title, 0, 'plan', '', 0])
  assert.deepEqual(created.bgmTags, fields.tags)

  const duplicatePrivateId = -4102
  await createPrivate(duplicatePrivateId, admin, '另一张手帐')
  const duplicate = await read<{ existingId: number }>(request(track(duplicatePrivateId) + '/publish', admin, 'POST', { ...fields, expectedOwner: adminId }), 409)
  assert.equal(duplicate.existingId, id)
  const linked = await read<Track>(request(track(duplicatePrivateId) + '/backfill', admin, 'POST', { bgmId: id, expectedOwner: adminId }))
  assert.deepEqual([linked.bgmId, linked.episode, linked.userTags[0]], [id, 4, '私人标签'])

  const editor = await read<{ revision: string }>(request(catalogPath + '/shared', alice))
  assert.equal((await request(catalogPath + '/shared', bob)).status, 403)
  const renamed = { ...fields, title: '银河信笺', summary: '修订后的作品简介', revision: editor.revision }
  assert.equal((await request(catalogPath + '/shared', bob, 'PUT', { ...renamed, expectedOwner: fixture.bob })).status, 403)
  const update = await read<{ revision: string }>(request(catalogPath + '/shared', alice, 'PUT', { ...renamed, expectedOwner: fixture.alice }))
  assert.notEqual(update.revision, editor.revision)
  assert.equal((await request(catalogPath + '/shared', alice, 'PUT', { ...renamed, expectedOwner: fixture.alice })).status, 409)
  const current = await read<{ data: Track[] }>(request('/api/tracks', bob))
  assert.deepEqual(current.data.filter(item => item.bgmId === id).map(item => [item.titleCn, item.episode]), [[renamed.title, 0]])
  assert.equal((await read<CatalogDetails>(request(catalogPath + '/details'))).summary, renamed.summary)
  const restricted = await read<{ revision: string }>(request(catalogPath + '/shared', admin, 'PUT', { ...renamed, tags: ['R18'], revision: update.revision, expectedOwner: adminId }))
  assert.equal((await request(catalogPath + '/details')).status, 404)
  assert.ok(!(await search(renamed.title)).data.some(hit => hit.bgmId === id))
  assert.ok((await search(renamed.title, bob)).data.some(hit => hit.bgmId === id))
  await read(request(catalogPath + '/shared', admin, 'PUT', { ...renamed, revision: restricted.revision, expectedOwner: adminId }))

  const originalOnlyId = -4104
  const originalOnlyTitle = '夜明けの鏡'
  await createPrivate(originalOnlyId, alice, originalOnlyTitle)
  const originalOnly = await read<Track>(request(track(originalOnlyId) + '/publish', alice, 'POST', {
    title: '', originalTitle: originalOnlyTitle, summary: '一部关于镜子的短篇动画', expectedOwner: fixture.alice,
  }), 201)
  assert.deepEqual([originalOnly.title, originalOnly.titleCn], [originalOnlyTitle, ''])
  const byOriginal = (await search(originalOnlyTitle)).data.find(hit => hit.bgmId === originalOnly.bgmId)
  assert.deepEqual([byOriginal?.name, byOriginal?.nameCn], [originalOnlyTitle, ''])
  const originalListing = await read<CatalogResult>(request('/api/catalog?q=' + encodeURIComponent(originalOnlyTitle)))
  assert.ok(originalListing.items.some(item => item.bgmId === originalOnly.bgmId && (item.nameCn || item.name) === originalOnlyTitle))

  const index = new Database(join(process.env.DATA_DIR!, 'bgm_index.db'))
  try {
    index.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE anime (bgm_id INTEGER PRIMARY KEY, name TEXT, name_cn TEXT, aliases TEXT, summary TEXT, date TEXT,
        end_date TEXT, eps INTEGER, tags TEXT, score REAL, nsfw INTEGER, votes INTEGER)`)
    index.prepare('INSERT INTO meta VALUES (?, ?)').run('built_at', String(Date.now()))
    index.prepare('INSERT INTO anime VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(8100, 'Galaxy Short', '银河信笺番外', '[]', '离线条目的简介', '1986-04-03', '1986-04-03', 1, '["科幻"]', 8, 0, 100)
  } finally { index.close() }
  const both = (await search(renamed.title)).data
  assert.ok(both.some(item => item.bgmId === 8100) && both.some(item => item.bgmId === id))
  const listing = '/api/catalog?q=' + encodeURIComponent(renamed.title) + '&sort=date&limit=1'
  assert.deepEqual((await read<CatalogResult>(request(listing))).items.map(item => item.bgmId), [8100])
  assert.deepEqual((await read<CatalogResult>(request(listing + '&offset=1'))).items.map(item => item.bgmId), [id])
  assert.equal(fixture.metrics.externalRequests, 0)
  console.log('PASS shared anime publishing, Chinese and original names, public tags, preservation of private progress and covers, catalog filters, adding, linking, edit permission, revisions and visibility')

  if (process.argv.includes('--browser')) {
    const { chromium } = createRequire(import.meta.url)(process.env.SHARED_ANIME_BROWSER_MODULE || 'playwright') as typeof import('playwright')
    const browser = await chromium.launch({ executablePath: process.env.SHARED_ANIME_CHROME_BIN, headless: true })
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 840 } })
      await context.route('**/*', route => new URL(route.request().url()).origin === fixture.browserOrigin ? route.continue() : route.abort())
      const page = await context.newPage()
      const browserErrors: string[] = []
      page.on('pageerror', error => browserErrors.push(error.message))
      const title = '失落的钟声'
      const originalTitle = '失われた鐘の音'
      await createPrivate(-4103, alice, title)
      await page.goto(fixture.browserOrigin + '/__agent-test/login/alice')
      const card = page.locator('.trk-row').filter({ hasText: title })
      await card.waitFor()
      const intro = page.getByRole('button', { name: '知道啦' })
      if (await intro.isVisible()) await intro.click()
      await card.getByRole('button', { name: '回填 BGM' }).click()
      await page.getByRole('button', { name: '补充公开资料' }).click()
      const dialog = page.locator('dialog[open]')
      const nameCn = dialog.getByLabel('中文名', { exact: true })
      const original = dialog.getByLabel('作品原名', { exact: true })
      const tags = dialog.getByLabel('公开标签', { exact: true })
      assert.equal(await nameCn.inputValue(), title)
      await original.fill(originalTitle)
      await dialog.getByLabel('简介', { exact: true }).fill('一部旧动画，讲的是寻找丢失钟声的旅程')
      await dialog.getByLabel('别名', { exact: true }).fill('失落钟声旧版')
      await tags.fill('OVA\n悬疑')
      assert(await dialog.locator('.shared-anime-form').evaluate(el => el.scrollWidth <= el.clientWidth))
      await dialog.getByRole('button', { name: '发布资料', exact: true }).click()
      await card.getByRole('button', { name: '作品资料' }).waitFor()
      await card.getByRole('button', { name: '作品资料' }).click()
      const editorRead = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/shared'), { timeout: 8000 })
      await dialog.getByRole('button', { name: '编辑公开资料' }).click()
      const editorResponse = await editorRead.catch(async (error: unknown) => {
        console.error('Public editor did not request its data:', browserErrors, await page.locator('dialog').allTextContents())
        throw error
      })
      assert.equal(editorResponse.status(), 200, await editorResponse.text())
      const summary = dialog.getByLabel('简介', { exact: true })
      assert.equal(await summary.inputValue({ timeout: 8000 }), '一部旧动画，讲的是寻找丢失钟声的旅程')
      assert.equal(await original.inputValue(), originalTitle)
      assert.equal(await tags.inputValue(), 'OVA\n悬疑')
      await summary.fill('钟声失落后，主角踏上寻找它的旅程')
      await tags.fill('OVA\n悬疑\n原创')
      await dialog.getByRole('button', { name: '保存资料', exact: true }).click()
      await dialog.getByText('钟声失落后，主角踏上寻找它的旅程', { exact: true }).waitFor()
      await page.keyboard.press('Escape')

      await page.setViewportSize({ width: 1180, height: 840 })
      await page.goto(fixture.browserOrigin + '/__agent-test/login/bob')
      await page.getByRole('button', { name: '加番', exact: true }).click()
      await page.getByRole('textbox', { name: '搜索要贴进手帐的番剧' }).fill('失落钟声旧版')
      const hit = page.locator('.add-hit').filter({ hasText: title })
      assert.equal(await hit.locator('.add-hit-title').textContent(), title)
      assert.deepEqual((await hit.locator('.add-hit-sub').textContent())?.split(' · '), [originalTitle, '用户补充'])
      await hit.getByRole('button', { name: '加入', exact: true }).click()
      await hit.getByText('已加入', { exact: true }).waitFor()
      await page.goto(fixture.browserOrigin + '/#/anime')
      await page.getByRole('button', { name: `查看 ${title} 的简介` }).click()
      await dialog.getByText('钟声失落后，主角踏上寻找它的旅程', { exact: true }).waitFor()
      await dialog.getByText(originalTitle, { exact: true }).waitFor()
      assert.deepEqual(await dialog.locator('.catalog-tags span').allTextContents(), ['OVA', '悬疑', '原创'])
      assert.equal(await dialog.getByRole('button', { name: '编辑公开资料' }).count(), 0)
      await dialog.getByRole('button', { name: '已在追番' }).waitFor()
      assert.deepEqual(browserErrors, [])
      console.log('PASS Chromium mobile publishing and desktop discovery, adding and details from another account')
    } finally { await browser.close() }
  }
} finally { await fixture.close() }
