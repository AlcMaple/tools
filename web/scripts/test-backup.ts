// 备份导入导出回归：导出 → 清空 → 导回逐字段对齐；旧备份不覆盖新进度；别人的备份只导追番；
// 套一层目录的 zip；coverFile 缺失回退；裸 JSON 导入保留已上传封面。
// 跑法：npm run test:backup
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

const dir = mkdtempSync(join(tmpdir(), 'maple-backup-')), cwd = process.cwd()
mkdirSync(join(dir, 'data'))
process.chdir(dir)
for (const key of Object.keys(process.env)) if (/^(AI_|AGENT_|SENTRY_|VITE_SENTRY_|SMTP_|GOOGLE_|MAPLETOOLS_ENV_FILE$|VERCEL$)/.test(key) || /^(?:https?_proxy|all_proxy|no_proxy)$/i.test(key)) delete process.env[key]
process.env.NODE_ENV = 'production'
process.env.DATA_DIR = join(dir, 'data')
process.env.AUTH_SECRET = randomBytes(48).toString('hex')
process.env.EMAIL_MODE = 'disabled'
writeFileSync(join(dir, 'data/calendar-cache.json'), JSON.stringify({ at: Date.now(), data: Array.from({ length: 7 }, (_, index) => ({ id: index + 1, label: String(index + 1), items: [] })) }))

const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici')
const previousDispatcher = getGlobalDispatcher()
const network = new MockAgent()
network.disableNetConnect()
setGlobalDispatcher(network)

let checks = 0
let closeDatabase: (() => void) | undefined
const check = async (name: string, fn: () => unknown) => { await fn(); console.log(`PASS B${++checks} ${name}`) }

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

// 用旧表启动，确认现有追番和本地封面经过迁移后仍可用
const legacy = new Database(join(dir, 'data/web.db'))
legacy.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash TEXT NOT NULL, password_enabled INTEGER NOT NULL DEFAULT 1,
    email TEXT, email_verified_at TEXT, token_version INTEGER NOT NULL DEFAULT 0,
    security_question TEXT, security_answer_hash TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, bgm_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'watching', episode INTEGER NOT NULL DEFAULT 0, total_episodes INTEGER,
    title TEXT NOT NULL DEFAULT '', title_cn TEXT NOT NULL DEFAULT '', cover TEXT NOT NULL DEFAULT '',
    air_weekday INTEGER NOT NULL DEFAULT 0, air_date TEXT NOT NULL DEFAULT '', score REAL NOT NULL DEFAULT 0,
    bgm_tags TEXT NOT NULL DEFAULT '[]', user_tags TEXT NOT NULL DEFAULT '[]', aliases TEXT NOT NULL DEFAULT '[]',
    extra TEXT NOT NULL DEFAULT '{}', observe_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0, cover_mime TEXT NOT NULL DEFAULT '',
    UNIQUE(user_id, bgm_id), FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  INSERT INTO users(id,username,pass_hash,created_at) VALUES(1,'legacy-fixture','unused','2026-01-01');
  INSERT INTO tracks(user_id,bgm_id,episode,title,cover,cover_mime,updated_at,created_at)
  VALUES(1,999,4,'旧追番','/api/tracks/999/cover-file','image/png',100,90);
`)
legacy.close()
mkdirSync(join(dir, 'data/covers'))
writeFileSync(join(dir, 'data/covers/1_999'), PNG)

const { db } = await import('../server/db')
try {
  closeDatabase = () => { db.close() }
  const legacyRow = db.prepare('SELECT episode, cover, cover_mime, cover_revision FROM tracks WHERE user_id=1 AND bgm_id=999').get() as { episode: number; cover: string; cover_mime: string; cover_revision: string }
  assert.deepEqual(legacyRow, { episode: 4, cover: '/api/tracks/999/cover-file', cover_mime: 'image/png', cover_revision: '' })
  assert.ok(readFileSync(join(dir, 'data/covers/1_999')).equals(PNG))
  db.prepare('UPDATE tracks SET episode=5 WHERE user_id=1 AND bgm_id=999').run()
  assert.equal((db.prepare('SELECT cover_revision FROM tracks WHERE user_id=1 AND bgm_id=999').get() as { cover_revision: string }).cover_revision, '')
  const rollbackVersion = db.transaction(() => {
    db.prepare("UPDATE tracks SET cover_mime='image/png' WHERE user_id=1 AND bgm_id=999").run()
    assert.match((db.prepare('SELECT cover_revision FROM tracks WHERE user_id=1 AND bgm_id=999').get() as { cover_revision: string }).cover_revision, /^[a-f0-9]{32}$/, 'new cover must generate a revision inside the transaction')
    throw new Error('fixture rollback')
  })
  assert.throws(() => rollbackVersion(), /fixture rollback/)
  assert.equal((db.prepare('SELECT cover_revision FROM tracks WHERE user_id=1 AND bgm_id=999').get() as { cover_revision: string }).cover_revision, '')
  console.log('PASS 旧库迁移：保留追番和封面，进度不换版本，事务回滚恢复版本')
  const { Hono } = await import('hono')
  const { issueSession } = await import('../server/auth')
  const { sameOriginGuard, securityHeaders } = await import('../server/security')
  const tracks = (await import('../server/tracks')).default
  assert.equal(db.prepare('SELECT count(*) FROM cover_events').pluck().get(), 0)
  assert.equal(db.prepare('SELECT cover FROM tracks WHERE user_id=1 AND bgm_id=999').pluck().get(), '/api/tracks/999/cover-file')
  assert.deepEqual(readFileSync(join(dir, 'data/covers/1_999')), PNG)
  const reviews = (await import('../server/reviews')).default
  const backup = (await import('../server/backup')).default
  const { coversDir } = await import('../server/data-dir')

  const app = new Hono()
  app.use('*', securityHeaders())
  app.use('/api/*', sameOriginGuard())
  app.route('/api/tracks', tracks)
  app.route('/api/reviews', reviews)
  app.route('/api/backup', backup)
  const origin = 'http://localhost'

  const addUser = (name: string) => Number(db.prepare('INSERT INTO users(username,pass_hash,created_at) VALUES(?,?,?)').run(name, randomBytes(16).toString('hex'), new Date().toISOString()).lastInsertRowid)
  const cookie = async (uid: number, username: string) => {
    const issuer = new Hono().get('/', async (c) => { await issueSession(c, { uid, username, tv: 0 }); return c.text('ok') })
    return (await issuer.request(origin)).headers.get('set-cookie')!.split(';')[0]
  }
  const alice = addUser('alice'), bob = addUser('bob')
  const aliceCk = await cookie(alice, 'alice'), bobCk = await cookie(bob, 'bob')

  const json = (path: string, method: string, body: unknown, ck: string) =>
    app.request(origin + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: ck }, body: body === undefined ? undefined : JSON.stringify(body) })
  const upload = (path: string, file: File, ck: string) => {
    const fd = new FormData()
    fd.append('file', file)
    return app.request(origin + path, { method: 'POST', headers: { Origin: origin, Cookie: ck }, body: fd })
  }
  const exportAs = async (format: string, ck: string) => {
    const res = await app.request(`${origin}/api/backup/export?format=${encodeURIComponent(format)}`, { headers: { Cookie: ck } })
    assert.equal(res.status, 200)
    return { res, bytes: new Uint8Array(await res.arrayBuffer()) }
  }
  const importFile = async (name: string, bytes: Uint8Array | string, ck: string) => {
    const res = await upload('/api/backup/import', new File([bytes as BlobPart], name), ck)
    const body = await res.json() as Record<string, any>
    return { status: res.status, body }
  }
  const rows = (uid: number) => db.prepare('SELECT * FROM tracks WHERE user_id = ? ORDER BY bgm_id').all(uid) as Record<string, any>[]
  const completeMetadata = (bgmId: number) => db.prepare("UPDATE tracks SET bgm_tags='[\"fixture\"]', aliases='[\"fixture\"]', air_date='2020-01-01', score=1 WHERE user_id=? AND bgm_id=?").run(alice, bgmId)

  // ── 造数据：两部番、一张本地封面、一条已发布点评 + 一条草稿 ────────────────────────
  assert.equal((await json('/api/tracks/100', 'PUT', { status: 'watching', episode: 3, title: 'Alpha', titleCn: '阿尔法', cover: 'https://lain.bgm.tv/r/400/a.jpg', userTags: ['神作'], goodEpisodes: [1, 2, 5], goodEpisodeNotes: { 5: '神回' }, favorite: 3 }, aliceCk)).status, 200)
  completeMetadata(100)
  assert.equal((await json('/api/tracks/200', 'PUT', { status: 'done', episode: 12, totalEpisodes: 12, title: 'Beta', cover: 'https://lain.bgm.tv/r/400/b.jpg' }, aliceCk)).status, 200)
  completeMetadata(200)
  // 新建时进度固定从 0 起，进度要第二次 PUT 才生效
  assert.equal((await json('/api/tracks/100', 'PUT', { episode: 3 }, aliceCk)).status, 200)
  assert.equal((await json('/api/tracks/200', 'PUT', { episode: 12 }, aliceCk)).status, 200)
  assert.equal((await upload('/api/tracks/100/cover', new File([PNG], 'c.png', { type: 'image/png' }), aliceCk)).status, 200)
  db.prepare("INSERT INTO review_contents (user_id,bgm_id,mode,body,published,published_at,created_at,updated_at) VALUES (?,?,?,?,1,?,?,?)").run(alice, 100, 'review', '这是我的点评', 1000, 900, 1000)
  db.prepare("INSERT INTO review_drafts (user_id,bgm_id,mode,body,updated_at) VALUES (?,?,?,?,?)").run(alice, 200, 'recommend', '草稿正文', 1100)
  const before = rows(alice)
  assert.equal(before.find((r) => r.bgm_id === 100)!.cover_mime, 'image/png')

  let zipBytes!: Uint8Array
  await check('导出 zip-md：含 data.json / README.md / covers/100.png', async () => {
    const { res, bytes } = await exportAs('zip-md', aliceCk)
    assert.match(res.headers.get('content-disposition') ?? '', /\.zip/)
    zipBytes = bytes
    const files = unzipSync(bytes)
    assert.deepEqual(Object.keys(files).sort(), ['README.md', 'covers/100.png', 'data.json'])
    const data = JSON.parse(strFromU8(files['data.json']))
    assert.equal(data.format, 'mapletools-backup')
    assert.equal(data.exportedBy.userId, alice)
    const t100 = data.tracks.find((t: any) => t.bgmId === 100)
    assert.equal(t100.coverFile, 'covers/100.png')
    assert.equal(t100.cover, '')
    assert.equal('coverRevision' in t100, false, 'display version must not change the backup format')
    assert.deepEqual(t100.goodEpisodes, [1, 2, 5])
    assert.equal(t100.favorite, 3)
    assert.equal(data.reviews.length, 2)
    const md = strFromU8(files['README.md'])
    assert.match(md, /\| 阿尔法 \| EP 3 \|/)
    assert.match(md, /第 5 集：神回/)
    assert.match(md, /这是我的点评/)
    assert.match(md, /\*\*草稿\*\*/)
  })

  await check('导出 md：单文件', async () => {
    const { res, bytes } = await exportAs('md', aliceCk)
    assert.match(res.headers.get('content-type') ?? '', /markdown/)
    assert.match(strFromU8(bytes), /^# alice 的追番备份/)
  })

  await check('清空后导回：追番 / 点评 / 封面逐字段对齐', async () => {
    db.prepare('DELETE FROM tracks WHERE user_id = ?').run(alice)
    db.prepare('DELETE FROM review_contents WHERE user_id = ?').run(alice)
    db.prepare('DELETE FROM review_drafts WHERE user_id = ?').run(alice)
    rmSync(join(coversDir, `${alice}_100`))
    const { status, body } = await importFile('backup.zip', zipBytes, aliceCk)
    assert.equal(status, 200, JSON.stringify(body))
    assert.deepEqual(body.tracks, { added: 2, updated: 0, skipped: 0 })
    assert.deepEqual(body.reviews, { imported: 2, skipped: 0 })
    assert.deepEqual(body.covers, { imported: 1, missing: 0 })
    assert.equal(body.foreignBackup, false)
    const after = rows(alice)
    assert.notEqual(after.find((r) => r.bgm_id === 100)!.cover_revision, before.find((r) => r.bgm_id === 100)!.cover_revision)
    for (const b of before) {
      const a = after.find((r) => r.bgm_id === b.bgm_id)!
      for (const col of ['status', 'episode', 'total_episodes', 'title', 'title_cn', 'cover', 'cover_mime', 'score', 'bgm_tags', 'user_tags', 'aliases', 'extra', 'observe_count', 'updated_at']) {
        assert.equal(a[col], b[col], `${b.bgm_id}.${col}`)
      }
    }
    assert.ok(readFileSync(join(coversDir, `${alice}_100`)).equals(PNG))
    const content = db.prepare('SELECT * FROM review_contents WHERE user_id = ? AND bgm_id = 100').get(alice) as any
    assert.equal(content.body, '这是我的点评')
    assert.equal(content.published, 1)
    assert.equal(content.published_at, 1000)
    const draft = db.prepare('SELECT * FROM review_drafts WHERE user_id = ? AND bgm_id = 200').get(alice) as any
    assert.equal(draft.body, '草稿正文')
  })

  await check('旧备份不覆盖更新的进度；同一份再导一次全 skipped', async () => {
    assert.equal((await json('/api/tracks/100', 'PUT', { episode: 7 }, aliceCk)).status, 200)
    const { body } = await importFile('backup.zip', zipBytes, aliceCk)
    assert.deepEqual(body.tracks, { added: 0, updated: 0, skipped: 2 })
    assert.equal(rows(alice).find((r) => r.bgm_id === 100)!.episode, 7)
  })

  await check('别人的备份：只导追番、封面复制到自己名下、点评不进', async () => {
    const { body } = await importFile('backup.zip', zipBytes, bobCk)
    assert.equal(body.foreignBackup, true)
    assert.equal(body.reviews, null)
    assert.deepEqual(body.tracks, { added: 2, updated: 0, skipped: 0 })
    assert.equal(rows(bob).find((r) => r.bgm_id === 100)!.episode, 3)
    assert.ok(existsSync(join(coversDir, `${bob}_100`)))
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM review_contents WHERE user_id = ?').get(bob) as any).n, 0)
  })

  await check('套了一层目录的 zip 也能导', async () => {
    const files = unzipSync(zipBytes)
    const nested: Record<string, Uint8Array> = { '__MACOSX/._x': new Uint8Array([1]) }
    for (const [k, v] of Object.entries(files)) nested[`mapletools-备份/${k}`] = v
    db.prepare('DELETE FROM tracks WHERE user_id = ?').run(bob)
    const { status, body } = await importFile('re.zip', zipSync(nested), bobCk)
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.tracks.added, 2)
    assert.equal(body.covers.imported, 1)
    assert.equal(db.prepare('SELECT action FROM cover_events WHERE uid=? AND bid=100 ORDER BY seq DESC LIMIT 1').pluck().get(alice), '备份恢复')
  })

  await check('coverFile 指的文件不在包里：回退网址、计入 missing', async () => {
    const files = unzipSync(zipBytes)
    const data = JSON.parse(strFromU8(files['data.json']))
    data.tracks.find((t: any) => t.bgmId === 100).cover = 'https://lain.bgm.tv/r/400/fallback.jpg'
    db.prepare('DELETE FROM tracks WHERE user_id = ?').run(bob)
    const { body } = await importFile('nocover.zip', zipSync({ 'data.json': strToU8(JSON.stringify(data)) }), bobCk)
    assert.deepEqual(body.covers, { imported: 0, missing: 1 })
    const r = rows(bob).find((r) => r.bgm_id === 100)!
    assert.equal(r.cover, 'https://lain.bgm.tv/r/400/fallback.jpg')
    assert.equal(r.cover_mime, '')
  })

  await check('裸 JSON 导入、条目更新但没带图：保留账号里已上传的封面', async () => {
    const previousRevision = rows(alice).find((r) => r.bgm_id === 100)!.cover_revision
    // alice 现在 100 有本地封面（上一步导回的）。造一份"更新"的裸 JSON，不带 coverFile。
    const files = unzipSync(zipBytes)
    const data = JSON.parse(strFromU8(files['data.json']))
    const t = data.tracks.find((t: any) => t.bgmId === 100)
    delete t.coverFile
    t.episode = 9
    t.updatedAt = Date.now() + 1
    data.reviews = []
    const { status, body } = await importFile('data.json', JSON.stringify(data), aliceCk)
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.tracks.updated, 1)
    const r = rows(alice).find((r) => r.bgm_id === 100)!
    assert.equal(r.episode, 9)
    assert.equal(r.cover_mime, 'image/png')
    assert.notEqual(r.cover_revision, previousRevision)
    assert.match(r.cover, /cover-file$/)
  })

  await check('带图备份覆盖已有封面时更新展示版本', async () => {
    db.prepare('UPDATE tracks SET updated_at=1 WHERE user_id=? AND bgm_id=100').run(alice)
    const previousRevision = rows(alice).find((r) => r.bgm_id === 100)!.cover_revision
    const files = unzipSync(zipBytes)
    const data = JSON.parse(strFromU8(files['data.json']))
    data.tracks.find((t: any) => t.bgmId === 100).updatedAt = Date.now()
    files['data.json'] = strToU8(JSON.stringify(data))
    const { status, body } = await importFile('replacement.zip', zipSync(files), aliceCk)
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.covers.imported, 1)
    assert.equal(db.prepare('SELECT action FROM cover_events WHERE uid=? AND bid=100 ORDER BY seq DESC LIMIT 1').pluck().get(alice), '备份恢复')
    assert.notEqual(rows(alice).find((r) => r.bgm_id === 100)!.cover_revision, previousRevision)
    assert.ok(readFileSync(join(coversDir, String(alice) + '_100')).equals(PNG))
  })

  await check('拒绝：非备份 JSON / rar / 越界 bgmId', async () => {
    assert.equal((await importFile('x.json', '{"hello":1}', aliceCk)).status, 400)
    assert.equal((await importFile('x.rar', new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]), aliceCk)).status, 400)
    const bad = { format: 'mapletools-backup', version: 1, tracks: [{ bgmId: 0, status: 'watching' }] }
    assert.equal((await importFile('bad.json', JSON.stringify(bad), aliceCk)).status, 400)
    const traversal = { format: 'mapletools-backup', version: 1, tracks: [{ bgmId: 5, status: 'watching', coverFile: '../etc/passwd', updatedAt: 1 }] }
    const { status, body } = await importFile('t.json', JSON.stringify(traversal), aliceCk)
    assert.equal(status, 200)
    assert.equal(body.covers.missing, 1)
  })

  await check('未登录 401', async () => {
    assert.equal((await app.request(`${origin}/api/backup/export`)).status, 401)
    assert.equal((await app.request(`${origin}/api/backup/export-ticket`, { method: 'POST', headers: { Origin: origin } })).status, 401)
  })

  await check('下载票据：不带 Cookie 也能下；改 format 或伪造票据被拒', async () => {
    const res = await json('/api/backup/export-ticket', 'POST', { format: 'md' }, aliceCk)
    assert.equal(res.status, 200)
    const { url } = await res.json() as { url: string }
    assert.match(url, /^\/api\/backup\/export\?format=md&ticket=/)
    const dl = await app.request(origin + url)
    assert.equal(dl.status, 200)
    assert.match(dl.headers.get('content-type') ?? '', /markdown/)
    assert.equal((await app.request(origin + url.replace('format=md', 'format=zip'))).status, 401)
    assert.equal((await app.request(origin + url.slice(0, -4) + 'xxxx')).status, 401)
    assert.equal((await json('/api/backup/export-ticket', 'POST', { format: 'rar' }, aliceCk)).status, 400)
  })

  await check('回滚展示版本触发器时保留追番和封面', () => {
    const beforeRollback = rows(alice).find((r) => r.bgm_id === 100)!
    db.exec('DROP TRIGGER IF EXISTS tracks_local_cover_revision_update')
    db.prepare('UPDATE tracks SET cover=cover WHERE user_id=? AND bgm_id=100').run(alice)
    assert.deepEqual(rows(alice).find((r) => r.bgm_id === 100), beforeRollback)
    assert.ok(readFileSync(join(coversDir, String(alice) + '_100')).equals(PNG))
  })

  console.log(`ALL ${checks} PASS`)
} finally {
  await new Promise<void>(resolve => setImmediate(resolve))
  closeDatabase?.()
  await network.close()
  setGlobalDispatcher(previousDispatcher)
  process.chdir(cwd)
  rmSync(dir, { recursive: true, force: true })
}
