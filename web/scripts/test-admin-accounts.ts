import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import type { AdminAccount } from '../shared/admin'

const directory = mkdtempSync(join(tmpdir(), 'maple-admin-'))
process.env.DATA_DIR = directory
process.env.FEEDBACK_ADMIN_USER_IDS = '1'
process.env.FEEDBACK_ADMIN_EMAIL = 'fixed@example.test'
process.env.AUTH_SECRET = 'local-admin-test-secret'
const file = join(directory, 'web.db')
const legacy = new Database(file)
legacy.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash TEXT NOT NULL, created_at TEXT NOT NULL
  );
  INSERT INTO users (username, pass_hash, created_at) VALUES
    ('owner','unused','2026-01-01'), ('alice','unused','2026-01-01'), ('bob','unused','2026-01-01'),
    ('carol','unused','2026-01-01'), ('fixed','unused','2026-01-01');
`)
legacy.close()

const { db } = await import('../server/db')
const { default: auth, issueSession } = await import('../server/auth')
const { default: feedback } = await import('../server/feedback')
const app = new Hono()
app.route('/auth', auth)
app.route('/feedback', feedback)
app.get('/session/:id', async c => {
  const uid = Number(c.req.param('id'))
  await issueSession(c, { uid, username: 'fixture', tv: 0 })
  return c.text('ok')
})

async function request(id: number, path: string, body?: unknown): Promise<Response> {
  return app.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie: cookies[id] ?? '', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
async function users(id: number): Promise<AdminAccount[]> {
  const res = await request(id, '/auth/admins')
  assert.equal(res.status, 200)
  return (await res.json()).users
}
const save = (actor: number, changes: unknown, expectedOwner = actor) => request(actor, '/auth/admins', { expectedOwner, changes })
async function flags(id: number): Promise<boolean[]> {
  const me = await request(id, '/auth/me')
  const feedback = await request(id, '/feedback/context')
  return [(await me.json()).admin, (await feedback.json()).admin]
}
async function resetToken(actor: number, username: string): Promise<string> {
  const response = await request(actor, '/auth/reset/issue', { username })
  assert.equal(response.status, 200)
  return new URL((await response.json()).url).searchParams.get('reset')!
}
const checkReset = async (token: string) => (await request(0, '/auth/reset/check?token=' + token)).status
const cookies: string[] = ['']
try {
  db.prepare('UPDATE users SET password_enabled = 0 WHERE id = 3').run()
  db.prepare('UPDATE users SET email = ? WHERE id = 5').run('Fixed@example.test')
  for (let id = 1; id <= 5; id++) {
    const res = await app.request('/session/' + id)
    cookies.push(res.headers.get('set-cookie')!.split(';')[0])
  }
  const limits = '/auth/admins/login-limits'
  const login = () => request(0, '/auth/login', { username: 'ALICE', password: 'wrong' })
  for (let i = 0; i < 10; i++) assert.equal((await login()).status, 401)
  for (let i = 0; i < 11; i++) assert.equal((await login()).status, 429)
  assert.equal((await request(2, limits)).status, 403)
  const rows: import('../shared/admin').LoginLimit[] = await (await request(1, limits)).json()
  assert.equal(rows.length, 2)
  const userLimit = { expectedOwner: 1, id: rows.find(row => row.name === 'alice')!.id }
  assert.equal((await request(2, limits, userLimit)).status, 403)
  assert.equal((await request(1, limits, { ...userLimit, expectedOwner: 2 })).status, 409)
  assert.equal((await request(1, limits, userLimit)).status, 200)
  assert.equal((await request(1, limits, userLimit)).status, 409)
  assert.equal((await login()).status, 429)
  assert.equal((await request(1, limits, { expectedOwner: 1, id: rows.find(row => row.kind === 'IP')!.id })).status, 200)
  assert.equal((await login()).status, 401)
  assert.equal(db.prepare("SELECT count(*) FROM admin_audit WHERE action = 'login.unlock'").pluck().get(), 2)

  const reviews = '/auth/admins/bgm'
  const snapshot = JSON.stringify({ work: {name:'A'} })
  db.prepare(`INSERT INTO bgm_reviews(subject,fingerprint,original,candidate,reason,first_seen,last_seen)
    VALUES (12909, 'fixture', ?, ?, '原名不同', 1, 1)`).run(snapshot,JSON.stringify({work:{name:'B'}}))
  const decision = { expectedOwner:1,id:1,revision:1,decision:'same' }
  assert.equal((await request(2,reviews)).status,403)
  assert.equal((await request(2,reviews,decision)).status,403)
  assert.equal((await (await request(1,reviews+'?count=1')).json()).count,1)
  assert.equal((await request(1,reviews,decision)).status,200)
  assert.equal((await request(1,reviews,decision)).status,409)
  assert.equal((await (await request(1,reviews+'?count=1')).json()).count,0)
  assert.equal((await (await request(1,reviews)).json()).rows[0].decision,'same')
  assert.equal((await request(1,reviews,{...decision,revision:2,decision:'pending'})).status,200)
  assert.equal((await request(1,reviews,{...decision,revision:3,decision:'same'})).status,200)
  console.log('PASS BGM review permissions, count, stale decision, reopen, accept')
  assert.deepEqual((await users(1)).filter(u => u.admin).map(u => u.id), [1])
  db.prepare("UPDATE users SET email_verified_at = 'verified' WHERE id = 5").run()
  assert.deepEqual((await users(5)).filter(u => u.configured).map(u => u.id).sort(), [1, 5])
  const promote = [{ id: 2, admin: true }, { id: 3, admin: true }]
  for (const id of [0, 2]) {
    assert.equal((await request(id, '/auth/admins')).status, 403)
    assert.equal((await save(id, promote)).status, 403)
  }
  assert.equal((await save(1, promote, 5)).status, 409)
  assert.equal((await save(1, [promote[0], { id: 99, admin: true }])).status, 404)
  assert.equal((await save(1, [promote[0], { id: 3, admin: 'yes' }])).status, 400)
  assert.equal((await save(1, [promote[0], promote[0]])).status, 400)
  assert.deepEqual(await flags(2), [false, false])
  const beforeGrant = await resetToken(1, 'alice')
  assert.equal((await save(1, promote)).status, 200)
  assert.equal(await checkReset(beforeGrant), 410)
  assert.deepEqual(await flags(2), [true, true])
  assert.deepEqual(await flags(3), [true, true])
  const persisted = new Database(file, { readonly: true })
  try {
    assert.deepEqual(persisted.prepare('SELECT id FROM users WHERE admin_granted = 1 ORDER BY id').pluck().all(), [2, 3])
  } finally { persisted.close() }
  assert.equal((await save(2, [{ id: 4, admin: true }])).status, 200)
  for (const id of [1, 2, 5]) assert.equal((await save(2, [{ id, admin: false }])).status, 409)
  assert.equal((await request(2, '/auth/reset/issue', { username: 'owner' })).status, 403)
  const byAlice = await resetToken(2, 'carol')
  assert.equal(await checkReset(byAlice), 200)
  assert.equal((await save(1, [{ id: 2, admin: false }])).status, 200)
  assert.deepEqual(await flags(2), [false, false])
  assert.equal((await save(2, [{ id: 3, admin: false }])).status, 403)
  assert.equal(await checkReset(byAlice), 410)
  assert.deepEqual(await flags(3), [true, true])
  assert.deepEqual(await flags(4), [true, true])
  console.log('PASS old accounts, fixed ID and verified email, batch grant and revoke, persistent roles, existing sessions, passwordless users, protected reset links and atomic validation')
} finally {
  db.close()
  rmSync(directory, { recursive: true, force: true })
}
