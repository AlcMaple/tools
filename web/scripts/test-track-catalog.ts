import sharp from 'sharp'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { createAgentUiFixture } from './agent-ui-fixture'

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
const blocked = globalThis.fetch
try {
  const id = 910011
  const index = new Database(join(process.cwd(), 'data/bgm_index.db'))
  index.exec(`CREATE TABLE anime (bgm_id INTEGER PRIMARY KEY, name TEXT, name_cn TEXT, aliases TEXT, date TEXT, score REAL, tags TEXT, nsfw INTEGER, eps INTEGER, votes INTEGER);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO anime VALUES (910011,'original','中文','["alias"]','2020-01-01',8,'["1","2","3","4","5","6","7"]',0,12,100);
    INSERT INTO anime VALUES (910012,'empty','','[]','2020-01-01',0,'[]',0,1,0)`)
  index.exec(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<236)
    INSERT INTO anime SELECT 920000+i,'original','中文','["alias"]','2020-01-01',8,'["喜剧"]',0,12,100 FROM ids`)
  index.close()
  let calls = 0
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/v0/subjects/91001')) {
      calls++
      throw new Error('fixture offline')
    }
    return blocked(input, init)
  }
  const { default: app } = await import('../server/index')
  const { issueSession } = await import('../server/auth')
  const issuer = new Hono().get('/', async c => {
    await issueSession(c, { uid: fixture.alice, username: 'ui_alice', tv: 0 })
    return c.text('ok')
  })
  const cookie = (await issuer.request('/')).headers.get('set-cookie')!.split(';')[0]
  const request = async (path: string, body?: object, method = 'PUT') => {
    const res = await app.request('/api/tracks' + path, {
      method: body ? method : 'GET', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.ok(res.ok, String(res.status))
    return res.json()
  }
  const db = fixture.db
  db.exec(`UPDATE tracks SET cover='fixture',air_date='2020-01-01';
    INSERT INTO anime_cover VALUES (910011,'https://lain.bgm.tv/a.jpg','ok',1),(910012,'','none',1)`)
  db.prepare(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<236)
    INSERT INTO tracks(user_id,bgm_id,title,title_cn,air_date,cover,bgm_tags,aliases,status,updated_at)
    SELECT ?,920000+i,'original','中文','2020-01-01','https://lain.bgm.tv/a.jpg','["喜剧"]','["alias"]','plan',1 FROM ids`).run(fixture.alice)
  const start = performance.now()
  const saved = await request('/' + id, { title: 'card', status: 'plan' })
  const add = performance.now() - start
  const times = []
  for (let n = 0; n < 31; n++) {
    const t = performance.now()
    const snapshot = await request('')
    assert.equal(snapshot.data.length, 240)
    times.push(performance.now() - t)
  }
  await delay(2300)
  console.log({ calls, add, median: times.sort((a,b) => a-b)[15], saved })
  assert.equal(calls, 0)
  assert.equal(saved.bgmTags.length, 7)
  assert.deepEqual(saved.aliases, ['alias'])
  assert.equal(saved.totalEpisodes, 12)
  assert.equal(saved.airWeekday, 3)
  assert.equal(saved.title, 'original')
  assert.equal(saved.titleCn, '中文')
  assert.equal(saved.score, 8)
  assert.equal(saved.cover, 'https://lain.bgm.tv/a.jpg')
  const { saveCatalogText, saveCatalogCover, clearCatalogCover, readCatalogCover } = await import('../server/bgm/catalog')
  const current = async () => (await request('')).data.find((t: { bgmId: number }) => t.bgmId === id)
  db.prepare('UPDATE users SET admin_granted=1 WHERE id=?').run(fixture.alice)
  const version = await request('/revision')
  const broken = new File([Uint8Array.of(255,216,255,217)], 'poster.jpg', { type: 'image/jpeg' })
  const jpeg = await sharp({ create: { width: 12, height: 16, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  const file = new File([new Uint8Array(jpeg)], 'poster.jpg', { type: 'image/jpeg' })
  saveCatalogText(id, { nameCn: '新版', tags: ['公共'] }, fixture.alice)
  await saveCatalogCover(id, file, fixture.alice)
  const changed = await current()
  assert.equal(changed.titleCn, '新版')
  assert.deepEqual(changed.bgmTags, ['公共'])
  assert.match(changed.cover, /^\/api\/catalog\/910011\/cover-file\?v=/)
  await assert.rejects(saveCatalogCover(id, broken, fixture.alice), /图片格式不支持/)
  assert.equal((await current()).cover, changed.cover)
  assert.ok(await readCatalogCover(id))
  const after = await request('/revision')
  assert.equal(after.rev, version.rev)
  assert.ok(after.viewRev > version.viewRev)
  await saveCatalogCover(id, file, fixture.alice)
  assert.notEqual((await current()).cover, changed.cover)
  await clearCatalogCover(id, fixture.alice)
  assert.equal((await current()).cover, saved.cover)
  await request('/' + id, { cover: 'https://example.org/my.png', userTags: ['个人'], totalEpisodes: 22, episode: 14, status: 'watching' })
  await saveCatalogCover(id, file, fixture.alice)
  saveCatalogText(id, { nameCn: '再改', tags: [] }, fixture.alice)
  const personal = await current()
  assert.deepEqual([personal.titleCn, personal.bgmTags, personal.userTags, personal.cover, personal.totalEpisodes, personal.episode, personal.status],
    ['再改', [], ['个人'], 'https://example.org/my.png', 22, 14, 'watching'])
  await request('/' + id, { titleCn: '自定义' })
  saveCatalogText(id, { nameCn: '第三版', tags: ['新标签'] }, fixture.alice)
  const replay = await request('/' + id, { addOnly: true, title: '旧卡片', status: 'plan', cover: 'old' })
  assert.deepEqual([replay.titleCn, replay.status, replay.cover, replay.bgmTags], ['自定义', 'watching', personal.cover, ['新标签']])
  db.prepare("UPDATE tracks SET title_cn='历史标题',extra='{}' WHERE bgm_id=?").run(id)
  assert.equal((await current()).titleCn, '历史标题')
  saveCatalogText(id+1, { nameCn: '加入前改名', tags: [] }, fixture.alice)
  const empty = await request('/add', { expectedOwner: fixture.alice, bgmId: id+1, title: 'card', titleCn: '', airDate: '', score: 0 }, 'POST')
  assert.equal(empty.titleCn, '加入前改名')
  await request('')
  await delay(100)
  assert.equal(calls, 0)
  assert.equal(fixture.metrics.externalRequests, 0)
  console.log('PASS catalog overrides, cover replacement/reset, personal edits, history, empty metadata and offline add')
} finally {
  await fixture.close()
  globalThis.fetch = blocked
}
