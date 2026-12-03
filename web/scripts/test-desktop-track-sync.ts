import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Hono } from 'hono'

const temp = resolve(tmpdir())
const dir = mkdtempSync(join(temp, 'maple-desktop-sync-'))
for (const key of Object.keys(process.env)) if (/^(AI_|AGENT_|SENTRY_|VITE_SENTRY_|SMTP_|GOOGLE_|MAPLETOOLS_ENV_FILE$|VERCEL$)/.test(key)) delete process.env[key]
process.env.NODE_ENV = 'production'
process.env.DATA_DIR = dir
process.env.AUTH_SECRET = randomBytes(48).toString('hex')
process.env.EMAIL_MODE = 'disabled'
const realFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('SYNC_TEST_NETWORK_DISABLED') }
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } })

const { db } = await import('../server/db')
try {
  const { issueSession } = await import('../server/auth')
  const { default: tracks } = await import('../server/tracks')
  const { fromWebSyncTracks, webTrackChanges, webTrackSyncFingerprint } = await import('../../src/renderer/src/utils/webTrackSync')
  const app = new Hono()
  const createUser = (name: string) => Number(db.prepare('INSERT INTO users(username,pass_hash,created_at) VALUES(?,?,?)').run(name, 'test', new Date().toISOString()).lastInsertRowid)
  const alice = createUser('alice'), bob = createUser('bob')
  app.get('/test-auth/:username', async (c) => {
    const username = c.req.param('username')
    await issueSession(c, { uid: username === 'alice' ? alice : bob, username, tv: 0 })
    return c.text('ok')
  })
  app.route('/api/tracks', tracks)
  const cookieOf = async (name: string) => (await app.request('/test-auth/' + name)).headers.get('set-cookie')!.split(';')[0]
  const aliceCookie = await cookieOf('alice'), bobCookie = await cookieOf('bob')
  const request = (path: string, method = 'GET', value?: unknown, cookie = aliceCookie) =>
    app.request(path, { method, headers: { Cookie: cookie, ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: value === undefined ? undefined : JSON.stringify(value) })
  const syncPath = '/api/tracks/sync'
  const site = { origin: 'https://maple.example', accountId: alice }
  const read = async (cookie = aliceCookie) => {
    const response = await request(syncPath, 'GET', undefined, cookie)
    assert.equal(response.status, 200)
    return await response.json() as { rev: number; count: number; data: Array<{ bgmId: number; extra: Record<string, unknown>; episode: number; cover: string; score: number }> }
  }

  const seed = db.prepare('INSERT INTO tracks(user_id,bgm_id,status,episode,total_episodes,title,score,user_tags,extra,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  const time = Date.UTC(2026, 0, 1)
  const webExtra = {
    subjectType: 'anime', appStatus: 'considering', episodeTotalMode: 'manual',
    goodEpisodes: [2], goodEpisodeNotes: { 2: '网页版备注' }, futureWebFeature: { pinned: true },
  }
  seed.run(alice, 101, 'plan', 2, 12, '带封面的作品', 8.5, '["网页版标签"]', JSON.stringify(webExtra), time, time + 1)
  seed.run(alice, 102, 'watching', 1, 12, '网页独有', 0, '[]', '{}', time, time + 1)
  seed.run(alice, 103, 'done', 4, 4, '漫画', 0, '[]', '{"subjectType":"manga"}', time, time + 1)
  seed.run(alice, -1021, 'considering', 0, null, '手填小说', 0, '[]', '{"subjectType":"novel","novelVolume":"SS2","novelChapter":"后记"}', time, time + 1)
  seed.run(bob, 101, 'watching', 7, 12, '另一位用户的追番', 0, '[]', '{}', time, time + 1)
  db.prepare('INSERT INTO girigiri_binding(bgm_id,girigiri_id) VALUES(101,?)').run('GV26595')

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  const upload = new FormData()
  upload.append('file', new File([png], 'cover.png', { type: 'image/png' }))
  const coverPath = '/api/tracks/101/cover-file'
  assert.equal((await app.request('/api/tracks/101/cover', { method: 'POST', headers: { Cookie: aliceCookie }, body: upload })).status, 200)
  const before = await read()
  const originals = fromWebSyncTracks(before.data, site)
  const mine = originals.find(t => t.bgmId === 101)!
  assert.equal(before.count, 4)
  assert.equal(originals.length, 4)
  assert.equal(mine.status, 'plan')
  assert.equal(mine.startedAt, new Date(time).toISOString())
  assert.equal(mine.cover, `${site.origin}${coverPath}#maple-account=${alice}`)
  assert.equal(originals.find(t => t.bgmId === -1021)?.novelChapter, '后记')
  assert.equal(originals.find(t => t.bgmId === 103)?.subjectType, 'manga')
  assert.throws(() => fromWebSyncTracks([...before.data, before.data[0]]), /重复/)
  assert.equal((await request(coverPath, 'GET', undefined, bobCookie)).status, 404)
  console.log('PASS full pull with anime, manga, novel, manual id, stable dates, status and account-scoped cover')

  const legacyMissing = { force: true, baseRev: before.rev, data: [{ bgmId: 101, status: 'plan', episode: 4 }] }
  assert.equal((await request(syncPath, 'POST', legacyMissing)).status, 409)
  assert.deepEqual(await read(), before)

  const local = [{ ...mine, episode: 5, goodEpisodes: [], goodEpisodeNotes: {}, userTags: [], cover: 'https://cover.example/stale.jpg' }]
  const firstPush = webTrackChanges(local, originals, '', false)
  const patch = (rev: number, changes: ReturnType<typeof webTrackChanges>, accountId = alice, cookie = aliceCookie) =>
    request(syncPath, 'PATCH', { accountId, baseRev: rev, ...changes }, cookie)
  assert.equal((await patch(before.rev, firstPush, bob)).status, 403)
  assert.equal((await patch(before.rev, firstPush)).status, 200)
  const uploaded = await read()
  const newMine = uploaded.data.find(r => r.bgmId === 101)!
  assert.equal(uploaded.count, 4)
  assert.equal(newMine.episode, 5)
  assert.equal(newMine.cover, coverPath)
  assert.equal(newMine.score, 8.5)
  assert.deepEqual(newMine.extra.futureWebFeature, webExtra.futureWebFeature)
  assert.deepEqual(newMine.extra.goodEpisodeNotes, webExtra.goodEpisodeNotes)
  assert.deepEqual(fromWebSyncTracks(uploaded.data).find(r => r.bgmId === 101)?.userTags, ['网页版标签'])
  assert.deepEqual(Buffer.from(await (await request(coverPath)).arrayBuffer()), png)
  assert.equal((await read(bobCookie)).data[0].episode, 7)
  console.log('PASS first upload preserves web-only rows, tags, marks, unknown fields, cover bytes and other account')

  let pulled = fromWebSyncTracks(uploaded.data, site)
  let baseline = webTrackSyncFingerprint(pulled)
  assert.equal((await request('/api/tracks/101', 'PUT', { userTags: ['另一端新增的标签'] })).status, 200)
  const latest = await read()
  const localEdit = pulled.map(t => t.bgmId === 101 ? { ...t, episode: 6 } : t)
  const mergedEdit = webTrackChanges(localEdit, fromWebSyncTracks(latest.data, site), baseline, false)
  assert.equal(mergedEdit.data.length, 1)
  assert.equal(mergedEdit.data[0].userTags, undefined)
  assert.equal((await patch(latest.rev, mergedEdit)).status, 200)
  const merged = await read()
  pulled = fromWebSyncTracks(merged.data, site)
  assert.equal(pulled.find(t => t.bgmId === 101)?.episode, 6)
  assert.deepEqual(pulled.find(t => t.bgmId === 101)?.userTags, ['另一端新增的标签'])
  console.log('PASS upload touches local fields and preserves a different field edited on the web after the last pull')
  baseline = webTrackSyncFingerprint(pulled)
  const changed = pulled.filter(t => t.bgmId !== 102).map(t => t.bgmId === 101 ? { ...t, goodEpisodes: [], goodEpisodeNotes: {} } : t)
  const edits = webTrackChanges(changed, pulled, baseline, true)
  assert.deepEqual(edits.deletedIds, [102])
  assert.throws(() => webTrackChanges(changed, pulled, baseline, false), /要删除/)
  assert.equal((await patch(before.rev, edits)).status, 409)
  assert.equal((await patch(merged.rev, { data: [...edits.data, { bgmId: 500 }], deletedIds: edits.deletedIds })).status, 400)
  assert.deepEqual(await read(), merged)
  assert.equal((await patch(merged.rev, edits)).status, 200)
  const after = await read()
  assert.equal(after.count, 3)
  assert(!after.data.some(row => row.bgmId === 102))
  assert.deepEqual(after.data.find(r => r.bgmId === 101)?.extra.goodEpisodes, [])
  assert.deepEqual(after.data.find(r => r.bgmId === 101)?.extra.futureWebFeature, webExtra.futureWebFeature)
  assert.deepEqual(db.prepare('SELECT girigiri_id FROM girigiri_binding WHERE bgm_id = 101').get(), { girigiri_id: 'GV26595' })
  console.log('PASS explicit deletion and clear, revision conflicts, atomic rejection and shared Girigiri binding')

  const legacyFull = after.data.map(row => ({ bgmId: row.bgmId, status: 'plan', episode: row.bgmId === 101 ? 6 : 0, extra: { appOrder: 1 } }))
  assert.equal((await request(syncPath, 'POST', { baseRev: after.rev, data: legacyFull })).status, 200)
  const roundTrip = await read()
  assert.deepEqual(roundTrip.data.find(r => r.bgmId === 101)?.extra.futureWebFeature, webExtra.futureWebFeature)
  assert.equal(roundTrip.data.find(r => r.bgmId === -1021)?.extra.novelChapter, '后记')
  console.log('PASS complete legacy upload merges supplied fields without dropping newer metadata')
} finally {
  globalThis.fetch = realFetch
  db.close()
  if (dir.startsWith(temp + sep)) rmSync(dir, { recursive: true, force: true })
}
