import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { createAgentUiFixture } from './agent-ui-fixture'
import { sharedAnimeIdFor } from '../shared/shared-anime'
import type { CoverAction, CoverDetail, CoverPage, CoverStatus } from '../shared/cover-check'

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
process.env.CATALOG_COVER_DAILY_LIMIT = '20'
const fixture = await createAgentUiFixture()
const { db, alice, bob, origin, originalFetch } = fixture
process.env.FEEDBACK_ADMIN_USER_IDS = String(alice)
const root = process.env.DATA_DIR!
const api = '/api/auth/admins/covers'
const login = async (name: string) =>
  (await originalFetch(origin + '/__agent-test/login/' + name, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]
const admin = await login('alice'), member = await login('bob')
const call = async (path: string, expected = 200, body?: string | Buffer, cookie = admin) => {
  const res = await originalFetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie, origin, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' }
      : body ? { 'Content-Type': 'multipart/form-data; boundary=fixture', Connection: 'close' } : {}) },
    body: Buffer.isBuffer(body) ? new Uint8Array(body) : body,
  })
  if (res.status !== expected) assert.fail(path + ' ' + res.status + ' expected ' + expected + ': ' + (await res.text()).slice(0, 200))
  if (path.startsWith(api)) assert.match(res.headers.get('cache-control') ?? '', /no-store/)
  return res
}
const list = async (query: string) => ((await (await call(api + '?view=list&' + query)).json()) as CoverPage).rows
const detail = async (bid: number, uid = 0) =>
  (await (await call(api + '?view=detail&uid=' + uid + '&bid=' + bid)).json()) as CoverDetail
const waitCheck = async (start = false) => {
  let s = (await (await call(api, 200, start ? '{}' : undefined)).json()) as CoverStatus
  for (let i = 0; i < 200 && s.progress; i++) {
    await delay(25)
    s = (await (await call(api)).json()) as CoverStatus
  }
  assert(!s.progress && !s.error, s.error)
  assert.equal(s.live!.pending, 0)
  return s.report!
}
const submit = async (data: object, status = 200, file?: Buffer, cookie = admin) => {
  const json = JSON.stringify(data)
  const form = file ? Buffer.concat([
    Buffer.from('--fixture\r\nContent-Disposition: form-data; name="data"\r\n\r\n' + json +
      '\r\n--fixture\r\nContent-Disposition: form-data; name="file"; filename="upload.png"\r\nContent-Type: image/png\r\n\r\n'),
    file, Buffer.from('\r\n--fixture--\r\n'),
  ]) : undefined
  const res = await call(api + '/resolve', status, form ?? json, cookie)
  return await res.json() as { label?: string; warning?: string; error?: string; code?: string }
}
async function apply(bid: number, uid: number, action: CoverAction, file?: Buffer) {
  const { review } = await detail(bid, uid)
  assert(review.actions.includes(action), JSON.stringify({ action, review }))
  const result = await submit({ expectedOwner: alice, bid, uid, action, revision: review.revision }, 200, file)
  assert(result.label && !result.warning)
  const report = await waitCheck()
  const events = (await detail(bid, uid)).events
  if (!review.extraFile) {
    assert.equal(events[0].action, result.label)
    assert.equal(events[0].actor, alice)
  }
  return report
}

const id = 145830
const disk = (bid: number, uid = 0) => join(root, uid ? 'covers' : 'catalog-covers', uid ? uid + '_' + bid : String(bid))
const scalar = (sql: string, ...args: (number | string)[]) => db.prepare(sql).pluck().get(...args)
const auditCount = () => scalar("SELECT count(*) FROM admin_audit WHERE action='cover.resolve'") as number
const jpeg = await sharp(Buffer.from(`<svg width="941" height="1306" xmlns="http://www.w3.org/2000/svg">
  <rect width="941" height="1306" fill="#264562"/><circle cx="580" cy="445" r="255" fill="#ffe6ae"/>
  <path d="M0 812L350 554L941 930V1306H0" fill="#72b1b5"/><path d="M0 1046L760 708L941 820V1306H0" fill="#386f80"/>
  <path d="M0 1140Q332 974 941 1140V1306H0" fill="#dae8de"/></svg>`)).jpeg().toBuffer()
const png = await sharp({ create: { width: 80, height: 96, channels: 3, background: '#df9a5c' } }).png().toBuffer()
const add = db.prepare("INSERT INTO catalog_override(bgm_id,cover_mime,cover_url,updated_at) VALUES (?,?,?,1)")
try {
  const idx = new Database(join(root, 'bgm_index.db'))
  idx.exec(`CREATE TABLE anime (bgm_id INTEGER PRIMARY KEY, name TEXT, name_cn TEXT, aliases TEXT, date TEXT, score REAL, tags TEXT, nsfw INTEGER, eps INTEGER, votes INTEGER);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)`)
  for (const bid of [id, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210])
    idx.prepare("INSERT INTO anime VALUES (?,'Sample',?,'[]','2026-11-25',8,'[]',0,12,100)").run(bid, bid === id ? '纸月来信' : '封面示例 ' + bid)
  idx.close()
  add.run(id, 'image/png', '')
  writeFileSync(disk(id), jpeg)
  const first = await waitCheck(true)
  assert.equal(first.global.bad, 1)
  const [row] = await list('state=bad')
  assert.deepEqual([row.bid, row.mime, row.recordedMime, row.dimensions], [id, 'image/jpeg', 'image/png', '941 × 1306'])
  db.prepare("UPDATE cover_inventory SET payload=json_remove(payload,'$.recordedMime') WHERE uid=0 AND bid=?").run(id)
  assert.equal((await list('state=bad'))[0].recordedMime, 'image/png')
  assert.equal((await list('state=all&kind=catalog&search=145830')).length, 1)
  assert.equal((await list('state=all&kind=catalog&search=210'))[0].source, '默认封面')
  assert.equal((await list('state=all&kind=catalog&search=999999')).length, 0)
  assert.deepEqual((await detail(210)).review.actions, ['upload'])
  const original = statSync(disk(id), { bigint: true })
  const initial = (await detail(id)).review
  assert.deepEqual(initial.actions, ['format', 'upload', 'reset'])
  const fix = { expectedOwner: alice, uid: 0, bid: id, action: 'format', revision: initial.revision }
  await submit(fix, 403, undefined, member)
  await submit(fix, 403, undefined, '')
  await submit({ ...fix, expectedOwner: bob }, 409)
  await submit({ ...fix, bid: 201 }, 409)
  await submit({ ...fix, uid: -1 }, 400)
  await submit({ ...fix, action: 'anything' }, 400)
  await submit({ ...fix, action: 'upload' }, 400)
  await submit(fix, 400, png)
  await submit({ ...fix, revision: '0'.repeat(64) }, 409)
  assert.equal(auditCount(), 0)
  assert.equal((await call('/api/catalog/' + id + '/cover-file?raw=1')).headers.get('content-type'), 'image/png')
  const corrected = await apply(id, 0, 'format')
  assert.deepEqual([corrected.global.bad,corrected.global.replaced,corrected.checked], [0,0,1])
  assert.equal(statSync(disk(id), { bigint: true }).mtimeNs, original.mtimeNs)
  assert.equal(statSync(disk(id), { bigint: true }).ino, original.ino)
  assert.deepEqual(readFileSync(disk(id)), jpeg)
  assert(Number(scalar('SELECT updated_at FROM catalog_override WHERE bgm_id=?', id)) > 1)
  assert.equal(scalar('SELECT count(*) FROM catalog_cover_updates'), 0)
  const raw = await call('/api/catalog/' + id + '/cover-file?raw=1')
  assert.equal(raw.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), jpeg)
  assert.match((await detail(id)).events[0].action, /PNG → JPEG/)
  assert.equal(auditCount(), 1)
  await submit(fix, 409)
  assert.equal(auditCount(), 1)
  const filteredLog = await (await call('/api/auth/admins/logs?action=cover.resolve&q=145830')).json() as { items: { detail: string }[] }
  assert.match(filteredLog.items[0].detail, /全站封面.*PNG → JPEG/)
  console.log('PASS format, old inventory, exact original, cache revision, operator, permissions, stale confirmation and replay')

  writeFileSync(disk(id), png)
  await waitCheck(true)
  const replacement = (await detail(id)).review
  assert(replacement.actions.includes('adopt') && !replacement.actions.includes('format'))
  await submit({ ...fix, revision: replacement.revision }, 409)
  writeFileSync(disk(id), jpeg)
  const stale = (await detail(id)).review
  assert(stale.recheck && !stale.actions.length)
  await submit({ ...fix, action: 'adopt', revision: replacement.revision }, 409)
  writeFileSync(disk(id), png)
  await waitCheck(true)
  const accepted = await apply(id, 0, 'adopt')
  assert.equal(accepted.global.bad, 0)
  assert.equal((await detail(id)).review.recordedMime, 'image/png')
  assert.equal(scalar('SELECT count(*) FROM catalog_cover_updates'), 1)
  assert.deepEqual(readFileSync(disk(id)), png)
  console.log('PASS changed bytes require deliberate adoption, new file after opening cannot be overwritten')

  add.run(201, 'image/jpeg', '')
  add.run(202, 'image/jpeg', '')
  writeFileSync(disk(202), png.subarray(0, 16))
  await waitCheck(true)
  assert.equal((await list('state=missing'))[0].bid, 201)
  assert.deepEqual((await detail(202)).review.actions, ['upload','reset'])
  const upload = { ...fix, action: 'upload', bid: 201, revision: (await detail(201)).review.revision }
  await submit(upload, 400, Buffer.from('invalid image'))
  await submit(upload, 400, png.subarray(0, 16))
  const large = await submit(upload, 400, Buffer.alloc(4 * 1024 * 1024 + 1))
  assert.match(large.error!, /4 MB/)
  assert(!existsSync(disk(201)))
  await apply(202, 0, 'reset')
  assert(!existsSync(disk(202)))
  assert.equal(scalar('SELECT count(*) FROM catalog_override WHERE bgm_id=202'), 0)
  const filled = await apply(201, 0, 'upload', jpeg)
  assert.equal(filled.global.bad, 0)
  assert.deepEqual(readFileSync(disk(201)), jpeg)
  assert.equal((await detail(201)).review.recordedMime, 'image/jpeg')
  const beforeAbort = auditCount()
  const old = (await detail(201)).review
  db.exec("CREATE TRIGGER fail_cover_action BEFORE INSERT ON admin_audit WHEN NEW.action='cover.resolve' BEGIN SELECT raise(ABORT,'audit failure'); END")
  try { await submit({ ...upload, revision: old.revision }, 500, png) }
  finally { db.exec('DROP TRIGGER fail_cover_action') }
  assert.deepEqual(readFileSync(disk(201)), jpeg)
  assert.equal((await detail(201)).review.revision, old.revision)
  assert.equal(auditCount(), beforeAbort)
  assert(!readdirSync(join(root, 'catalog-covers')).some(file => /\.(tmp|bak)$/.test(file)))
  console.log('PASS missing and corrupt covers, invalid upload, metadata, file and journal rollback')

  const who = bob, bid = 104
  const extra = { catalogCover: false, favorite: 4, custom: { memo: '保留' } }
  db.prepare('UPDATE tracks SET extra=? WHERE user_id=? AND bgm_id=?').run(JSON.stringify(extra),who,bid)
  const version = () => Number(scalar('SELECT tracks_rev FROM users WHERE id=?', who))
  const previous = version()
  assert.equal((await list('state=all&who=' + who + '&search=104')).length, 1)
  await apply(bid, who, 'upload', png)
  assert.equal(version(), previous+1)
  assert.equal(scalar('SELECT cover FROM tracks WHERE user_id=? AND bgm_id=?', who, bid), '/api/tracks/104/cover-file')
  const readPersonal = () => scalar('SELECT cover_revision FROM tracks WHERE user_id=? AND bgm_id=?', who, bid)
  db.prepare("UPDATE tracks SET cover_mime='image/jpeg' WHERE user_id=? AND bgm_id=?").run(who,bid)
  assert((await detail(bid, who)).review.recheck)
  await waitCheck(true)
  const oldRevision = readPersonal()
  await apply(bid, who, 'format')
  assert.notEqual(readPersonal(), oldRevision)
  assert.deepEqual(readFileSync(disk(bid,who)), png)
  assert.equal((await call('/api/tracks/104/cover-file?raw=1', 200, undefined, member)).headers.get('content-type'), 'image/png')
  await call('/api/tracks/104/cover-file?raw=1',404)
  assert.equal(version(),previous+2)
  const log = db.prepare("SELECT target_id, target_name, detail FROM admin_audit WHERE action='cover.resolve' ORDER BY id DESC LIMIT 1").get() as Record<string, string>
  assert.equal(log.target_id, String(who))
  assert(!JSON.stringify(log).includes('另一位用户的条目'))
  await apply(bid, who, 'reset')
  assert(!existsSync(disk(bid,who)))
  assert.equal(scalar('SELECT count(*) FROM tracks WHERE user_id=? AND bgm_id=?', who,bid),1)
  assert.equal(scalar("SELECT cover || cover_mime FROM tracks WHERE user_id=? AND bgm_id=?",who,bid),'')
  assert.equal(readPersonal(),'')
  assert.deepEqual(JSON.parse(String(scalar('SELECT extra FROM tracks WHERE user_id=? AND bgm_id=?',who,bid))),
    { favorite: 4, custom: { memo: '保留' } })
  assert.equal(version(), previous+3)
  assert((await list('state=changed&who=' + who)).some(r=>r.change==='正常移除'))
  writeFileSync(disk(bid, who), jpeg)
  await waitCheck(true)
  const orphan = await detail(bid, who)
  assert(orphan.review.actions.includes('adopt') && orphan.review.actions.includes('discard'))
  await apply(bid, who, 'adopt')
  assert.equal((await detail(bid, who)).review.recordedMime,'image/jpeg')
  assert.deepEqual(readFileSync(disk(bid,who)),jpeg)
  const { withCoverFileLock } = await import('../server/cover-file-lock')
  const { resolveCover } = await import('../server/cover-actions')
  const existing = (await detail(bid,who)).review
  const actor = { uid: alice, tv: 0 }
  let queued: Promise<string> | undefined
  await withCoverFileLock(who,bid,async () => {
    queued = resolveCover({uid:who,bid},actor,existing.revision,'reset')
    await delay(5)
    process.env.FEEDBACK_ADMIN_USER_IDS = ''
  })
  try { await assert.rejects(queued!, /管理权限已变化/) }
  finally { process.env.FEEDBACK_ADMIN_USER_IDS = String(alice) }
  assert.deepEqual(readFileSync(disk(bid,who)), jpeg)
  console.log('PASS personal default, upload, permission isolation, sync revision, history, reset and orphan recovery')

  const { publishSharedAnime, findSharedAnime, sharedAnimeCoverUrl } = await import('../server/shared-anime')
  const pub = sharedAnimeIdFor(71)
  publishSharedAnime(pub, bob, -71, { title:'公开样本', originalTitle:'', summary:'封面测试', aliases:[], tags:[], date:'',endDate:'',episodes:1 }, {mime:'image/jpeg',bytes:png})
  await waitCheck(true)
  const oldURL = sharedAnimeCoverUrl(pub), editVersion = findSharedAnime(pub)?.revision
  await apply(pub,0,'format')
  assert.notEqual(sharedAnimeCoverUrl(pub), oldURL)
  assert.notEqual(findSharedAnime(pub)?.revision,editVersion)
  assert.deepEqual(scalar('SELECT bytes FROM shared_anime_covers WHERE bgm_id=?',pub),png)
  assert.equal(scalar('SELECT mime FROM shared_anime_covers WHERE bgm_id=?',pub),'image/png')
  writeFileSync(disk(pub),jpeg)
  await waitCheck(true)
  assert.deepEqual((await detail(pub)).review.actions,['discard'])
  assert.deepEqual(Buffer.from(await (await call(api + '?view=image&original=1&extra=1&uid=0&bid=' + pub)).arrayBuffer()),jpeg)
  await apply(pub,0,'discard')
  assert(!existsSync(disk(pub)))
  assert.deepEqual(scalar('SELECT bytes FROM shared_anime_covers WHERE bgm_id=?',pub),png)
  await apply(pub,0,'reset')
  assert.equal(sharedAnimeCoverUrl(pub),'')
  assert((await list('kind=shared&state=all')).some(row=>row.bid===pub))
  await apply(pub,0,'upload',jpeg)
  assert.deepEqual(scalar('SELECT bytes FROM shared_anime_covers WHERE bgm_id=?',pub),jpeg)
  console.log('PASS shared entry correction, revision, duplicate file cleanup, reset and reupload from history')

  unlinkSync(disk(201))
  db.prepare('DELETE FROM catalog_override WHERE bgm_id=201').run()
  writeFileSync(disk(203),png)
  writeFileSync(disk(204,9999),png)
  await waitCheck(true)
  assert.deepEqual((await detail(204,9999)).review.actions,['discard'])
  await apply(204,9999,'discard')
  assert(!existsSync(disk(204,9999)))
  await apply(203,0,'adopt')
  assert.deepEqual(readFileSync(disk(203)),png)
  await apply(201,0,'confirm-removed')
  assert.equal((await list('state=missing')).length,0)
  add.run(901, 'image/png', '')
  writeFileSync(disk(901), jpeg)
  await waitCheck(true)
  assert.deepEqual((await detail(901)).review.actions,['format','reset'])
  await apply(901,0,'format')
  assert.deepEqual(readFileSync(disk(901)),jpeg)
  if (process.platform !== 'win32') {
    symlinkSync(disk(id), disk(204))
    await waitCheck(true)
    const unsafe = (await detail(204)).review
    assert.deepEqual(unsafe.actions, [])
    await submit({ ...fix, bid:204, revision:unsafe.revision, action:'discard' },409)
    assert.deepEqual(readFileSync(disk(id)),png)
    unlinkSync(disk(204))
  }
  console.log('PASS unowned files and missing records can be resolved without creating users or tracks')

  const { Agent, MockAgent } = await import('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  const pool = mock.get('https://8.8.8.8')
  const dispatch = Agent.prototype.dispatch
  let attempts = 0
  try {
    Agent.prototype.dispatch = function(opts,handler) {
      if (String(opts.origin) !== 'https://8.8.8.8') return dispatch.call(this,opts,handler)
      attempts++
      return pool.dispatch(opts,handler)
    }
    for (const i of [205,206,207,208]) add.run(i, '', 'https://8.8.8.8/' + i + '?private=hidden')
    await waitCheck(true)
    assert.equal((await list('state=legacy&kind=catalog')).length,4)
    const legacy = await detail(205)
    assert.equal(legacy.review.host,'8.8.8.8')
    assert(!JSON.stringify(legacy).includes('private=hidden'))
    assert.equal(attempts,0)
    pool.intercept({path:'/205?private=hidden'}).reply(200,jpeg)
    pool.intercept({path:'/206?private=hidden'}).reply(503,'busy')
    pool.intercept({path:'/207?private=hidden'}).reply(200,()=>{process.env.FEEDBACK_ADMIN_USER_IDS='';return jpeg})
    pool.intercept({path:'/208?private=hidden'}).reply(200,()=> {
      db.prepare("UPDATE catalog_override SET cover_url='',cover_mime='image/png',updated_at=2 WHERE bgm_id=208").run()
      writeFileSync(disk(208),png)
      return jpeg
    })
    await apply(205,0,'import')
    assert.deepEqual(readFileSync(disk(205)),jpeg)
    assert.equal(scalar('SELECT cover_url FROM catalog_override WHERE bgm_id=205'),'')
    const fail = await submit({ ...fix, bid:206, action:'import', revision:(await detail(206)).review.revision },400)
    assert.match(fail.error!, /503/)
    assert.equal(attempts,2)
    assert(!existsSync(disk(206)))
    assert.equal(scalar('SELECT cover_url FROM catalog_override WHERE bgm_id=206'),'https://8.8.8.8/206?private=hidden')
    const rev = (await detail(207)).review.revision
    try { await submit({ ...fix, bid:207, action:'import', revision:rev },403) }
    finally { process.env.FEEDBACK_ADMIN_USER_IDS=String(alice) }
    assert(!existsSync(disk(207)))
    assert.equal(attempts,3)
    const changed = await submit({ ...fix, bid:208, action:'import', revision:(await detail(208)).review.revision },409)
    assert.equal(changed.code, 'COVER_CHANGED')
    assert.deepEqual(readFileSync(disk(208)),png)
    assert.equal(scalar('SELECT cover_mime FROM catalog_override WHERE bgm_id=208'), 'image/png')
    assert.equal(attempts,4)
    console.log('PASS legacy links: no fetch on view, import on approval, HTTP 503, revocation and replacement during download')
  } finally {
    Agent.prototype.dispatch=dispatch
    await mock.close()
  }
  assert.equal((await list('state=bad')).length,0)
  assert.equal((await waitCheck(true)).global.bad,0)
  await apply(210,0,'upload',png)
  const day = Math.floor((Date.now()+8*3600000)/86400000)
  const quota = db.prepare('INSERT INTO catalog_cover_updates(day,admin_id,bgm_id) VALUES(?,?,?)')
  for (let i=0; i<20; i++) quota.run(day,alice,9000+i)
  const capped = await submit({ ...fix, bid:209, action:'upload', revision:(await detail(209)).review.revision },429,jpeg)
  assert.equal(capped.code,'CATALOG_COVER_DAILY_LIMIT')
  assert(!existsSync(disk(209)))
  assert.equal(scalar('SELECT count(*) FROM catalog_override WHERE bgm_id=209'),0)
  db.prepare('DELETE FROM catalog_cover_updates WHERE bgm_id BETWEEN 9000 AND 9019').run()
  console.log('PASS exact-ID lookup for untouched defaults, daily limit preserved')
  console.log('PASS all actions, no remaining anomalies')

  if (process.env.COVER_SHOTS) {
    await apply(id,0,'upload',jpeg)
    db.prepare("UPDATE catalog_override SET cover_mime='image/png' WHERE bgm_id=?").run(id)
    await waitCheck(true)
    const sample = join(root,'replacement.jpg')
    writeFileSync(sample,jpeg)
    const { checkCoverUI } = await import('./test-cover-actions-ui')
    await checkCoverUI(origin, process.env.COVER_SHOTS, sample, () => {
      assert.equal(scalar('SELECT cover_mime FROM catalog_override WHERE bgm_id=?',id),'image/png')
      assert.deepEqual(readFileSync(disk(id)),jpeg)
    }, async () => {
      assert.equal(scalar('SELECT cover_mime FROM catalog_override WHERE bgm_id=?',id),'image/jpeg')
      assert.deepEqual(readFileSync(disk(id)),jpeg)
      unlinkSync(disk(id))
      await waitCheck(true)
    })
    assert.deepEqual(readFileSync(disk(id)),jpeg)
    assert.equal((await waitCheck()).global.bad,0)
  }
} finally {
  await fixture.close()
}
