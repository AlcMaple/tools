import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { AdminAuditPage } from '../shared/admin-audit'
import { createAgentUiFixture } from './agent-ui-fixture'

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
const { db, alice, bob } = fixture
process.env.FEEDBACK_ADMIN_USER_IDS = String(alice)
const directory = process.env.DATA_DIR!
const logs = '/api/auth/admins/logs'
const catalog = '/api/catalog/301'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhioAAAAASUVORK5CYII=', 'base64')
const login = async (name: string) => (await fixture.originalFetch(fixture.origin + '/__agent-test/login/' + name, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]
const owner = await login('alice'), editor = await login('bob'), member = await login('empty')
const read = async <T>(path: string, cookie = owner, method = 'GET', body?: unknown, status = 200): Promise<T> => {
  const form = Buffer.isBuffer(body)
  const res = await fixture.originalFetch(fixture.origin + path, { method, redirect: 'manual',
    headers: { cookie, ...(form ? { 'Content-Type': 'multipart/form-data; boundary=audit-fixture', Connection: 'close' } : body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: form ? new Uint8Array(body) : body !== undefined ? JSON.stringify(body) : undefined,
  })
  const reply = await res.text()
  assert.equal(res.status, status, method + ' ' + path + ': ' + reply.slice(0, 500))
  if (path.startsWith(logs)) assert.equal(res.headers.get('cache-control'), 'no-store')
  return JSON.parse(reply) as T
}
const entries = (query = '') => read<AdminAuditPage>(logs + query)
const cover = (key = 'file', data?: unknown): Buffer => Buffer.concat([
  Buffer.from(data ? `--audit-fixture\r\nContent-Disposition: form-data; name="data"\r\n\r\n${JSON.stringify(data)}\r\n` : ''),
  Buffer.from(`--audit-fixture\r\nContent-Disposition: form-data; name="${key}"; filename="fixture.png"\r\nContent-Type: image/png\r\n\r\n`),
  png, Buffer.from('\r\n--audit-fixture--\r\n'),
])
const grant = (changes: unknown[], status = 200) => read('/api/auth/admins', owner, 'POST', { expectedOwner: alice, changes }, status)
const local = new Date(Date.now() + 8 * 3600000)
const minute = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 12, 6, 30)

try {
  const index = new Database(join(directory, 'bgm_index.db'))
  index.exec(`CREATE TABLE anime (bgm_id INTEGER PRIMARY KEY, name TEXT, name_cn TEXT, aliases TEXT, date TEXT, score REAL, tags TEXT, nsfw INTEGER, eps INTEGER, votes INTEGER);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO anime VALUES (301,'Paper Moon','纸月','[]','2026-10-01',8,'[]',0,12,100)`)
  index.close()
  const other = (db.prepare("SELECT id FROM users WHERE username='ui_empty'").get() as { id: number }).id
  await read(logs, '', 'GET', undefined, 403)
  await read(logs, member, 'GET', undefined, 403)
  await grant([{ id: bob, admin: true }, { id: 99999, admin: true }], 404)
  assert.equal((await entries()).items.length, 0)
  await grant([{ id: bob, admin: true }, { id: other, restrictedCatalog: true }])
  await grant([{ id: bob, admin: true }, { id: other, restrictedCatalog: true }])
  await read(logs, member, 'GET', undefined, 403)
  const batch = await read<AdminAuditPage>(logs, editor)
  assert.deepEqual(batch.items.map(x => [x.actorName, x.action, x.targetName]), [
    ['ui_alice', 'restricted.grant', 'ui_empty'], ['ui_alice', 'admin.grant', 'ui_bob'],
  ])
  const track = '/api/tracks/-3701'
  await read(track, editor, 'PUT', { title: '只存在于手帐', episode: 4, status: 'watching' })
  await read(track, editor, 'PUT', { episode: 5 })
  await read(track + '/cover', editor, 'POST', cover())
  const fields = { title: '投稿作品', summary: '公开简介', expectedOwner: bob }
  const shared = await read<{ bgmId: number }>(track + '/publish', editor, 'POST', fields, 201)
  const publicPath = '/api/catalog/' + shared.bgmId + '/shared'
  const authored = await read<{ revision: string }>(publicPath, editor)
  const own = await read<{ revision: string }>(publicPath, editor, 'PUT', cover('cover', { ...fields, revision: authored.revision }))
  const thread = await read<{ id: string }>('/api/feedback', editor, 'POST', { category: 'other', body: '私人的反馈正文', requestId: randomUUID() }, 201)
  const feedback = '/api/feedback/' + thread.id
  await read(feedback + '/replies', editor, 'POST', { body: '个人补充', requestId: randomUUID() }, 201)
  await read(feedback + '/seen', editor, 'POST', {})
  assert.deepEqual((await entries()).items, batch.items)
  console.log('PASS batch grants are atomic; private tracking, progress, covers, own public submission and personal feedback create no audit entries')

  const moderated = await read<{ revision: string }>(publicPath, owner, 'PUT', cover('cover', { ...fields, revision: own.revision, expectedOwner: alice, summary: '更正简介' }))
  await read(publicPath, owner, 'PUT', { ...fields, revision: moderated.revision, expectedOwner: alice, summary: '更正简介', removeCover: true })
  await read(catalog, editor, 'PUT', { nameCn: '纸上月', tags: ['奇幻'] })
  await read(catalog, editor, 'PUT', { nameCn: '纸上月', tags: ['奇幻'] })
  await read(catalog + '/cover', editor, 'POST', cover())
  await read(catalog + '/cover', editor, 'POST', cover())
  await read(catalog + '/cover', editor, 'DELETE')
  await read(catalog + '/cover', editor, 'DELETE')
  await read(catalog + '/cover', editor, 'POST', {}, 400)
  const covers = (await entries('?q=' + encodeURIComponent('纸上月'))).items.filter(x => x.action.startsWith('cover.'))
  assert.deepEqual(covers.map(x => x.action), ['cover.remove', 'cover.update', 'cover.upload'])
  assert.equal(db.prepare('SELECT COUNT(*) FROM catalog_cover_updates WHERE admin_id = ? AND bgm_id = ?').pluck().get(bob, 301), 1)
  assert(covers.every(x => x.actorId === bob && x.actorName === 'ui_bob' && x.targetId === '301'))
  assert.deepEqual((await entries('?q=' + shared.bgmId)).items.map(x => x.action), ['cover.remove', 'cover.update', 'anime.edit'])
  await read('/api/catalog/genres', editor, 'PUT', { genres: [{ tag: '奇幻', visible: false }] })
  await read('/api/catalog/genres', editor, 'PUT', { genres: [{ tag: '奇幻', visible: true }] })
  const watch = catalog + '/external-watch', downloads = catalog + '/downloads'
  const secret = 'private-link-marker'
  const watchBody = { total: 12, revision: '', links: { 1: 'https://example.test/show/01?token=' + secret } }
  const saved = await read<{ revision: string }>(watch, editor, 'PUT', watchBody)
  await read(watch, editor, 'PUT', watchBody, 409)
  await read(watch, editor, 'PUT', { ...watchBody, revision: saved.revision, links: {} })
  const item = { id: randomUUID(), title: '发布', quality: '', kind: 'page', group: 'season', url: 'https://example.test/' + secret }
  const plan = { total: 12, infer: false, links: { 1: 'https://example.test/' + secret + '.mp4' } }
  const manual = await read<{ revision: string }>(downloads, editor, 'PUT', { revision: '', links: [item], episodePlan: plan })
  await read(downloads, editor, 'PUT', { revision: '', links: [] }, 409)
  await read(downloads, editor, 'PUT', { revision: manual.revision, links: [], episodePlan: null })
  await read(feedback + '/replies', owner, 'POST', { body: '不应写入日志的回复', asAdmin: true, requestId: randomUUID() }, 201)
  await read(feedback + '/status', owner, 'POST', { status: 'resolved' })
  const notice = db.prepare("INSERT INTO feedback_notifications(thread_id,recipient,subject,body,state) VALUES (?,'','','','failed')").run(thread.id).lastInsertRowid
  await read(feedback + '/notifications/' + notice + '/retry', owner, 'POST', {})
  const reset = await read<{url:string}>('/api/auth/reset/issue', owner, 'POST', { username: 'ui_empty' })
  await grant([{ id: bob, admin: false }, { id: other, restrictedCatalog: false }])
  await read(logs, editor, 'GET', undefined, 403)
  await read(catalog + '/cover', editor, 'POST', cover(), 403)
  const history = (await entries()).items
  assert.deepEqual(history.map(x => x.action).reverse(), [
    'admin.grant', 'restricted.grant', 'anime.edit', 'cover.update', 'cover.remove', 'anime.edit', 'cover.upload', 'cover.update', 'cover.remove',
    'genre.hide', 'genre.show', 'watch.set', 'watch.clear', 'download.set', 'download.episodes', 'download.clear', 'download.episodes',
    'feedback.reply', 'feedback.status', 'feedback.retry', 'reset.issue', 'admin.revoke', 'restricted.revoke',
  ])
  assert.equal(history.find(x => x.action === 'watch.set')?.detail, '第 1 集')
  assert.equal(history.find(x => x.action === 'download.set')?.detail, '新增 1 条')
  for (const privateValue of [secret, new URL(reset.url).searchParams.get('reset')!, '私人的反馈正文', '个人补充', '不应写入日志的回复', '只存在于手帐']) {
    assert(!JSON.stringify(history).includes(privateValue))
  }
  db.prepare("UPDATE users SET username='renamed' WHERE id=?").run(bob)
  assert.deepEqual((await entries('?q=UI_BOB')).items.filter(x => x.action === 'admin.grant').map(x => x.targetName), ['ui_bob'])
  console.log('PASS all 19 named actions, original actor and target names, no duplicate/no-op/conflict entries, no raw links, reset tokens or feedback bodies')

  const file = join(directory,'catalog-downloads/301.json'), beforeFile = readFileSync(file)
  // 延迟到事务提交才触发约束错误：此时新文件已改名，才能真正检验文件和日志一起回滚
  db.exec(`CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY); CREATE TABLE fixture_fail(v REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER fixture_commit_fail AFTER INSERT ON admin_audit BEGIN INSERT INTO fixture_fail VALUES(1); END;`)
  await read(downloads, owner, 'PUT', { revision: JSON.parse(beforeFile.toString()).revision, links: [item] }, 500)
  await read(catalog + '/cover', owner, 'POST', cover(), 500)
  await grant([{ id: bob, admin: true }], 500)
  db.exec('DROP TRIGGER fixture_commit_fail')
  assert.deepEqual(readFileSync(file), beforeFile)
  assert.equal((await fixture.originalFetch(fixture.origin + catalog + '/cover-file')).status, 404)
  assert.equal((db.prepare('SELECT admin_granted AS n FROM users WHERE id=?').get(bob) as {n:number}).n, 0)
  assert.deepEqual((await entries()).items, history)
  console.log('PASS failed database commit restores download file, cover state, permissions and log together')

  const times = db.prepare('UPDATE admin_audit SET at = ? WHERE id = ?')
  for (const [index, entry] of covers.entries()) times.run(minute + [-1, 59_999, 60_000][index], entry.id)
  const range = `?from=${minute}&to=${minute}&q=Ui_BoB&action=cover.update`
  assert.deepEqual((await entries(range)).items.map(x => x.id), [covers[1].id])
  assert.deepEqual((await entries(`?from=${minute}&to=${minute}&q=301`)).items.filter(x => x.action.startsWith('cover.')).map(x => x.id), [covers[1].id])
  assert.equal((await entries('?q=%25')).items.length, 0)
  assert.deepEqual((await entries('?q=' + encodeURIComponent('上传封面'))).items.map(x => x.action), ['cover.upload'])
  for (const bad of ['from=x', 'to=5', 'from=60000&to=0', 'action=unknown', 'before=0', 'q=' + 'z'.repeat(101)]) await read(logs + '?' + bad, owner, 'GET', undefined, 400)
  const { recordAdminAction } = await import('../server/admin-audit')
  db.transaction(() => { for (let n = 0; n < 45; n++) recordAdminAction(alice, 'genre.show', '', '分页样本') })()
  const first = await entries('?q=' + encodeURIComponent('分页样本'))
  recordAdminAction(alice, 'genre.hide', '', '分页样本')
  const second = await entries('?q=' + encodeURIComponent('分页样本') + '&before=' + first.next)
  assert.equal(first.items.length, 40); assert.equal(second.items.length, 5); assert.equal(second.next, null)
  assert.equal(new Set([...first.items, ...second.items].map(x => x.id)).size, 45)
  const persisted = new Database(join(directory,'web.db'), { readonly: true })
  try { assert.equal(persisted.prepare('SELECT count(*) FROM admin_audit').pluck().get(), history.length + 46) } finally { persisted.close() }
  console.log('PASS inclusive end minute, combined search/type/time, invalid inputs, cursor paging under concurrent insertion and persisted history')
  if (process.env.ADMIN_AUDIT_CHROME) {
    const { checkAuditBrowser } = await import('./fixtures/admin-audit-browser')
    await checkAuditBrowser(fixture.browserOrigin, minute)
  }
} finally { await fixture.close() }
