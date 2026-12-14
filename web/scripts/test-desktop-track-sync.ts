import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Hono } from 'hono'
import { strFromU8, unzipSync } from 'fflate'
import type { PlaybackBindingEntry } from '../shared/playback-binding'
import { mergeLibrary, type DesktopLibraryJournal, type DesktopLibrarySnapshot } from '../shared/desktop-library'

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
  const {
    fromWebSyncTracks, mergeWebTracks, playbackPullConflicts, playbackSyncBaseline,
    webTrackChanges, webTrackSyncFingerprint, webPlaybackChanges,
  } = await import('../../src/renderer/src/utils/webTrackSync')
  const app = new Hono()
  const createUser = (name: string) => Number(db.prepare('INSERT INTO users(username,pass_hash,created_at) VALUES(?,?,?)').run(name, 'test', new Date().toISOString()).lastInsertRowid)
  const alice = createUser('alice'), bob = createUser('bob')
  app.get('/test-auth/:username', async (c) => {
    const username = c.req.param('username')
    await issueSession(c, { uid: username === 'alice' ? alice : bob, username, tv: 0 })
    return c.text('ok')
  })
  app.route('/api/tracks', tracks)
  app.route('/api/xifan', (await import('../server/xifan')).default)
  app.route('/api/girigiri', (await import('../server/girigiri')).default)
  app.route('/api/player', (await import('../server/player')).default)
  app.route('/api/backup', (await import('../server/backup')).default)
  const cookieOf = async (name: string) => (await app.request('/test-auth/' + name)).headers.get('set-cookie')!.split(';')[0]
  const aliceCookie = await cookieOf('alice'), bobCookie = await cookieOf('bob')
  const request = (path: string, method = 'GET', value?: unknown, cookie = aliceCookie) =>
    app.request(path, { method, headers: { Cookie: cookie, ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: value === undefined ? undefined : JSON.stringify(value) })
  const syncPath = '/api/tracks/sync'
  const site = { origin: 'https://maple.example', accountId: alice }
  const read = async (cookie = aliceCookie) => {
    const response = await request(syncPath, 'GET', undefined, cookie)
    assert.equal(response.status, 200)
    return await response.json() as {
      rev: number; count: number; playbackBindings: PlaybackBindingEntry[]
      data: Array<{ bgmId: number; extra: Record<string, unknown>; episode: number; cover: string; score: number }>
    }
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

  const localLinks = [
    { source: 'Bilibili' as const, sourceKey: 'https://www.bilibili.com/video/BV1234567890', sourceTitle: 'B 站' },
    { source: 'Aowu' as const, sourceKey: 'https://aowu.tv/w/test', sourceTitle: '嗷呜' },
    { source: 'Custom' as const, sourceKey: 'https://private.example/play', sourceTitle: '自定义' },
  ]
  const oldDesktop = { source: 'Xifan' as const, sourceKey: 'https://next.xifanacg.com/anime/222?episode=1', sourceTitle: '旧桌面绑定' }
  db.prepare("UPDATE tracks SET extra = json_set(extra, '$.bindings', json(?)) WHERE user_id = ? AND bgm_id = 101")
    .run(JSON.stringify([oldDesktop, ...localLinks]), alice)
  db.prepare("INSERT INTO xifan_binding(bgm_id,xifan_id,source_version) VALUES(101,111,'next')").run()
  const pick = (entries: PlaybackBindingEntry[], bgmId: number, source: PlaybackBindingEntry['source']) =>
    entries.find(entry => entry.bgmId === bgmId && entry.source === source)?.binding
  const lookup = (source: string, cookie: string) => request(`/api/${source}/locate`, 'POST', { bgmId: 101 }, cookie)
  const starting = await read()
  assert.equal(pick(starting.playbackBindings, 101, 'xifan')?.id, '222')
  assert.equal(pick((await read(bobCookie)).playbackBindings, 101, 'xifan')?.id, '111')
  assert.equal((await (await lookup('xifan', '')).json()).bound.xifanId, 111)
  assert.equal((await (await lookup('xifan', aliceCookie)).json()).bound.xifanId, 222)

  assert.equal((await request('/api/xifan/bind', 'POST', { bgmId: 101, xifanId: 333 }, '')).status, 401)
  assert.equal((await request('/api/xifan/bind', 'POST', { bgmId: 101, xifanId: 333, xifanName: '网页稀饭', epOffset: 18, accountId: bob })).status, 200)
  assert.equal((await request('/api/girigiri/bind', 'POST', { bgmId: 101, girigiriId: 'GV789', epOffset: 4 })).status, 200)
  assert.equal((await request('/api/girigiri/bind', 'POST', { bgmId: 600, girigiriId: 'GV890' })).status, 200)
  const cloud = await read()
  assert.equal(cloud.rev, starting.rev + 3)
  assert.equal((await patch(starting.rev, { data: [], deletedIds: [] })).status, 409)
  const aliceList = await (await request('/api/girigiri/bindings')).json()
  assert.equal(aliceList.data[101].girigiriId, 'GV789')
  assert.equal(aliceList.data[600].girigiriId, 'GV890')
  const bobList = await (await request('/api/girigiri/bindings', 'GET', undefined, bobCookie)).json()
  assert.equal(bobList.data[101].girigiriId, 'GV26595')
  assert.equal(bobList.data[600], undefined)
  assert.equal((await (await lookup('xifan', aliceCookie)).json()).bound.epOffset, 18)
  const alicePage = await request('/api/player/page?src=girigiri&id=GV789&ep=5&bgmId=101')
  assert.equal(alicePage.status, 200)
  assert.match(await alicePage.text(), /src=xifan&id=333&ep=19&bgmId=101/)
  const bobPage = await request('/api/player/page?src=girigiri&id=GV26595&ep=1&bgmId=101', 'GET', undefined, bobCookie)
  assert.equal(bobPage.status, 200)
  assert.match(await bobPage.text(), /src=xifan&id=111&ep=1&bgmId=101/)
  console.log('PASS web playback and revisions are account scoped, including bindings outside the web track list')

  const account = `${site.origin}:${alice}`
  const webTracks = fromWebSyncTracks(cloud.data, site)
  const webTrack = webTracks.find(track => track.bgmId === 101)!
  const desktop = [
    { ...webTrack, bindings: [oldDesktop, ...localLinks] },
    { ...webTrack, bgmId: 600, title: '只在本机的追番', bindings: [...localLinks] },
  ]
  const mergedDesktop = mergeWebTracks(webTracks, desktop, cloud.playbackBindings, account)
  const retained = mergedDesktop.find(track => track.bgmId === 101)!
  assert.deepEqual(retained.bindings.slice(0, 4), [oldDesktop, ...localLinks])
  assert.equal(retained.bindings.find(slot => slot.source === 'Girigiri')?.epOffset, 4)
  const retainedLocal = mergedDesktop.find(track => track.bgmId === 600)!
  assert.deepEqual(retainedLocal.bindings.slice(0, 3), localLinks)
  assert.equal(retainedLocal.bindings[3].sourceKey, 'https://ani.girigirilove.com/detail/890')
  assert.equal(webTrackChanges(mergedDesktop, webTracks, webTrackSyncFingerprint(webTracks), true).data.some(row => row.extra?.bindings !== undefined), false)

  const [conflict] = playbackPullConflicts(desktop, cloud.playbackBindings, account)
  assert.equal(conflict.key, '101:xifan')
  const adopted = mergeWebTracks(webTracks, desktop, cloud.playbackBindings, account, new Set([conflict.key]))
  const baselinePlayback = playbackSyncBaseline(adopted, cloud.playbackBindings, account)
  assert.equal((await request('/api/xifan/bind', 'POST', { bgmId: 101, xifanId: 444, epOffset: 2 })).status, 200)
  const webEdited = await read()
  const following = mergeWebTracks(webTracks, adopted, webEdited.playbackBindings, account)
  const xifanUrl = (rows: typeof following) => rows.find(track => track.bgmId === 101)?.bindings.find(slot => slot.source === 'Xifan')?.sourceKey
  assert.equal(xifanUrl(adopted), 'https://next.xifanacg.com/anime/333')
  assert.equal(xifanUrl(following), 'https://next.xifanacg.com/anime/444')
  assert.equal(xifanUrl(mergeWebTracks(webTracks, adopted, webEdited.playbackBindings, `${site.origin}:${bob}`)), xifanUrl(adopted))
  console.log('PASS pull keeps local-only titles and links and updates imported bindings for the same account')

  const edited = following.map(track => track.bgmId === 101 ? {
    ...track, bindings: [
      ...track.bindings.filter(slot => slot.source !== 'Girigiri'),
      { source: 'Girigiri' as const, sourceKey: 'https://bg.girigirilove.com/watch/GV902.html?key=test-only', sourceTitle: '桌面改绑' },
    ],
  } : track)
  const changes = webPlaybackChanges(edited, webEdited.playbackBindings, baselinePlayback)
  assert.deepEqual(changes, [{ bgmId: 101, source: 'girigiri', binding: { id: 'GV902', name: '桌面改绑', epOffset: 0 } }])
  const invalidChange = { ...changes[0], source: 'Bilibili' } as unknown as PlaybackBindingEntry
  assert.equal((await patch(webEdited.rev, { data: [{ bgmId: 101, episode: 11 }], deletedIds: [], playbackChanges: [invalidChange] })).status, 400)
  assert.deepEqual(await read(), webEdited)
  assert.equal((await patch(webEdited.rev, { data: [], deletedIds: [], playbackChanges: changes }, bob, aliceCookie)).status, 403)
  assert.equal((await patch(webEdited.rev, { data: [], deletedIds: [], playbackChanges: changes })).status, 200)
  const saved = await read()
  assert.equal((await (await lookup('girigiri', aliceCookie)).json()).bound.girigiriId, 'GV902')
  assert.equal(pick(saved.playbackBindings, 101, 'xifan')?.id, '444')
  assert.doesNotMatch(JSON.stringify(saved), /test-only/)

  const removeBase = playbackSyncBaseline(edited, saved.playbackBindings, account)
  const removed = edited.map(track => track.bgmId === 101
    ? { ...track, bindings: track.bindings.filter(slot => slot.source !== 'Girigiri') } : track)
  const removal = webPlaybackChanges(removed, saved.playbackBindings, removeBase)
  assert.deepEqual(removal, [{ bgmId: 101, source: 'girigiri', binding: null }])
  assert.equal((await patch(saved.rev, { data: [], deletedIds: [], playbackChanges: removal })).status, 200)
  assert.equal(pick((await read()).playbackBindings, 101, 'girigiri'), null)
  assert.equal((await (await request('/api/girigiri/bindings')).json()).data[101], undefined)
  assert.equal((await (await lookup('girigiri', '')).json()).bound.girigiriId, 'GV26595')
  console.log('PASS desktop per-source upload and removal, input validation and isolation from shared defaults')

  const exportResponse = await request('/api/backup/export')
  assert.equal(exportResponse.status, 200)
  const zip = unzipSync(new Uint8Array(await exportResponse.arrayBuffer()))
  const exportData = JSON.parse(strFromU8(zip['data.json']))
  assert.equal(pick(exportData.playbackBindings, 101, 'girigiri'), null)
  assert.equal(pick(exportData.playbackBindings, 600, 'girigiri')?.id, 'GV890')
  db.prepare('DELETE FROM account_playback_bindings WHERE user_id = ? AND bgm_id = 600').run(alice)
  const importArchive = (cookie: string) => {
    const payload = new FormData()
    payload.append('file', new File([zip['data.json']], 'data.json'))
    return app.request('/api/backup/import', { method: 'POST', headers: { Cookie: cookie }, body: payload })
  }
  assert.equal((await importArchive(bobCookie)).status, 200)
  assert.equal(pick((await read(bobCookie)).playbackBindings, 600, 'girigiri'), undefined)
  assert.equal((await importArchive(aliceCookie)).status, 200)
  assert.equal(pick((await read()).playbackBindings, 600, 'girigiri')?.id, 'GV890')
  console.log('PASS backup restores personal bindings only for the original account')

  const { readMigrationSource, legacyKeys, desktopRemote, getDesktopBatch, trackRows } = await import('../../src/renderer/src/stores/desktopLibraryData')
  const getDesktop = async (cookie = aliceCookie) => {
    const response = await request(syncPath + '?desktop=1', 'GET', undefined, cookie)
    assert.equal(response.status, 200)
    return { ...(await response.json() as DesktopLibrarySnapshot), origin: site.origin }
  }
  const sendDesktop = (batch: ReturnType<typeof getDesktopBatch>, cookie = aliceCookie) =>
    request(syncPath, 'PATCH', { ...batch, desktopSchema: 1 }, cookie)
  const beforeMigration = await getDesktop()
  const imageName = createHash('sha1').update(png).digest('hex') + '.png'
  const imageUrl = '/api/tracks/desktop-image/' + imageName
  assert.equal((await app.request(imageUrl, { method: 'PUT', headers: { Cookie: aliceCookie }, body: Uint8Array.from(png) })).status, 200)
  const archive = readMigrationSource({
    [legacyKeys.tracks]: JSON.stringify([{ bgmId: 701, title: '本机旧追番', episode: 3 }]),
    [legacyKeys.log]: JSON.stringify([{ id: 2, text: '旧记录' }]),
    [legacyKeys.miaoyu]: JSON.stringify([{ id: 'story-1', text: '妙语', comments: [], images: [{ hash: imageName.slice(0, 40), ext: 'png' }] }]),
  })
  const pc = trackRows([{ ...mine, updatedAt: new Date(Date.now() + 1000).toISOString(),
    bindings: [{ source: 'Bilibili', sourceKey: 'BV1example', sourceTitle: '本机绑定' }], notes: ['本机备注'], cover: undefined }])
  const webData = desktopRemote(beforeMigration)
  const source = mergeLibrary({}, pc, archive.data, {}, true).view
  const preview = mergeLibrary({}, source, webData, beforeMigration.tombstones, true)
  const migration = getDesktopBatch(beforeMigration, webData, preview.view)
  assert.equal((await sendDesktop(migration, bobCookie)).status, 403)
  assert.equal((await sendDesktop(migration)).status, 200)
  const migrated = await getDesktop()
  const migratedData = desktopRemote(migrated)
  assert.equal(migrated.enabled, true)
  assert.equal(migratedData.log?.['2'].title, '旧记录')
  assert.equal(migratedData.miaoyu?.['story-1'].text, '妙语')
  assert.deepEqual(migratedData.tracks?.['101'].notes, ['本机备注'])
  assert.ok(migratedData.bindings?.['101'])
  assert.equal(migratedData.tracks?.['701'].episode, 3)
  assert.deepEqual(Buffer.from(await (await request(coverPath)).arrayBuffer()), png)
  assert.deepEqual(Buffer.from(await (await request(imageUrl)).arrayBuffer()), png)
  assert.equal((await request(imageUrl, 'GET', undefined, bobCookie)).status, 404)
  assert.equal((await request(syncPath, 'POST', { force: true, data: migrated.data })).status, 409)
  assert.deepEqual((await getDesktop(bobCookie)).privateData, {})
  console.log('PASS two-source migration retains local notes, images, playback links and protects migrated accounts')

  const draft = structuredClone(migratedData)
  draft.tracks!['101'].episode = 14
  const offline = getDesktopBatch(migrated, migratedData, draft)
  const persisted = JSON.stringify({ initialized: true, base: migratedData, working: draft, conflicts: [],
    batch: { request: offline, expected: draft, before: migratedData } } satisfies DesktopLibraryJournal)
  assert.equal((await sendDesktop(offline)).status, 200)
  const afterLostAck = await getDesktop()
  const restarted = JSON.parse(persisted) as DesktopLibraryJournal
  assert.equal((await sendDesktop(restarted.batch!.request)).status, 200)
  assert.equal((await getDesktop()).rev, afterLostAck.rev)
  assert.equal((await sendDesktop({ ...offline, data: [{ bgmId: 101, episode: 19 }] })).status, 400)

  const start = desktopRemote(afterLostAck)
  const desktopDraft = structuredClone(start)
  desktopDraft.tracks!['101'].episode = 8
  desktopDraft.tracks!['101'].notes = ['离线修改']
  desktopDraft.tracks!['101'].updatedAt = new Date(Date.now() - 5000).toISOString()
  assert.equal((await request('/api/tracks/101', 'PUT', { episode: 9 })).status, 200)
  const current = await getDesktop()
  const reconciled = mergeLibrary(start, desktopDraft, desktopRemote(current), current.tombstones)
  assert.equal(reconciled.view.tracks?.['101'].episode, 9)
  assert.deepEqual(reconciled.view.tracks?.['101'].notes, ['离线修改'])
  assert.equal(reconciled.conflicts.length, 0)
  desktopDraft.tracks!['101'].updatedAt = new Date(Date.now() + 500).toISOString()
  const desktopWins = mergeLibrary(start, desktopDraft, desktopRemote(current), current.tombstones)
  assert.equal(desktopWins.view.tracks?.['101'].episode, 8)
  assert.equal(desktopWins.conflicts.length, 0)
  const noteBase = { miaoyu: { post: { id: 'post', text: '原文', comments: [] } } }
  const leftPost = { id: 'post', text: '原文', comments: [{ id: 'desk', text: '桌面评论' }] }
  const rightPost = { id: 'post', text: '原文', comments: [{ id: 'web', text: '另一台设备评论' }] }
  const notes = mergeLibrary(noteBase, { miaoyu: { post: leftPost } }, { miaoyu: { post: rightPost } }, {})
  assert.deepEqual(notes.view.miaoyu?.post.comments, [...rightPost.comments, ...leftPost.comments])
  assert.equal(notes.conflicts.length, 0)
  assert.equal(mergeLibrary({}, { recommendations: { rec: { status: 'pending', createdAt: '2025-04-01T00:00:00Z' } } },
    { recommendations: { rec: { status: 'accepted', createdAt: '2025-05-01T00:00:00Z' } } }, {}, true).conflicts.length, 1)
  assert.equal((await sendDesktop(getDesktopBatch(current, desktopRemote(current), reconciled.view))).status, 200)
  assert.equal((await request('/api/tracks/701', 'DELETE')).status, 200)
  const removedState = await getDesktop()
  const editedOffline = structuredClone(start)
  editedOffline.tracks!['701'].episode = 6
  const afterDelete = mergeLibrary(start, editedOffline, desktopRemote(removedState), removedState.tombstones)
  assert.equal(afterDelete.view.tracks?.['701'], undefined)
  assert.ok(afterDelete.conflicts.some(item => item.id === '701'))
  console.log('PASS durable batch replay, conflicting progress, disjoint edits and stale deletion')

  const catalog = [
    ...Array.from({ length: 2242 }, (_, i) => ({ bgmId: -10_000 - i, title: '动画 ' + i, subjectType: 'anime', episode: 1 })),
    ...Array.from({ length: 4 }, (_, i) => ({ bgmId: -20_000 - i, title: '漫画 ' + i, subjectType: 'manga', episode: 2 })),
    ...Array.from({ length: 2 }, (_, i) => ({ bgmId: -30_000 - i, title: '小说 ' + i, subjectType: 'novel', novelChapter: '后记' })),
  ]
  const largeLegacy = readMigrationSource({
    [legacyKeys.tracks]: JSON.stringify(catalog),
    [legacyKeys.recommendations]: JSON.stringify(Array.from({ length: 11 }, (_, i) => ({ id: 'rec-' + i, bgmId: -10_000 - i, toWhom: '测试读者' }))),
  })
  const bobSnapshot = await getDesktop(bobCookie)
  const bobBase = desktopRemote(bobSnapshot)
  const largeMerge = mergeLibrary({}, largeLegacy.data, bobBase, bobSnapshot.tombstones, true)
  const largeBatch = getDesktopBatch(bobSnapshot, bobBase, largeMerge.view)
  assert.equal(largeBatch.data.length, 2248)
  assert.equal((await sendDesktop(largeBatch, bobCookie)).status, 200)
  const largeRemote = desktopRemote(await getDesktop(bobCookie))
  const migratedCatalog = Object.values(largeRemote.tracks ?? {}).filter(row => Number(row.bgmId) <= -10_000)
  assert.equal(migratedCatalog.filter(row => row.subjectType === 'anime').length, 2242)
  assert.equal(migratedCatalog.filter(row => row.subjectType === 'manga').length, 4)
  assert.equal(migratedCatalog.filter(row => row.subjectType === 'novel' && row.novelChapter === '后记').length, 2)
  assert.equal(Object.keys(largeRemote.recommendations ?? {}).length, 11)
  assert.ok(largeRemote.tracks?.['101'])
  console.log('PASS migration at the reported library size, including animation, manga, novels and recommendations')
} finally {
  globalThis.fetch = realFetch
  db.close()
  if (dir.startsWith(temp + sep)) rmSync(dir, { recursive: true, force: true })
}
