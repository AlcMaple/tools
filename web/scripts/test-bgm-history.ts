import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import Database from 'better-sqlite3'
import { decide, mismatch, replay, reviewList } from '../server/bgm/reviews'

const root = mkdtempSync(join(tmpdir(), 'bgm-history-'))
const path = join(root, 'bgm_index.db')
const run = (name: string, n = 19, fail = false, date = '2020-01-01', cn = '译名') => {
  const items = Array.from({ length: n }, (_, i) => ({ type: 2, id: i + 1, name: '普通' + i }))
  const data = [...items, ...(name ? [{ type: 2, id: 12909, name, name_cn: cn, date }] : [])]
  writeFileSync(join(root, 's'), data.map((x) => JSON.stringify(x)).join('\n'))
  writeFileSync(join(root, 'e'), JSON.stringify({ subject_id: 12909, id: 1, type: 0, name }))
  writeFileSync(
    join(root, 'r'),
    JSON.stringify({ subject_id: 1, related_subject_id: 12909, relation_type: name === 'B' ? 2 : 1 }),
  )
  const r = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'scripts/build-bgm-index.ts',
      '--file',
      join(root, 's'),
      '--episode-file',
      join(root, 'e'),
      '--relation-file',
      join(root, 'r'),
    ],
    { encoding: 'utf8', env: { ...process.env, DATA_DIR: root } },
  )
  if (fail) assert.notEqual(r.status, 0)
  else assert.equal(r.status, 0, r.stderr)
}
const get = (sql: string) => {
  const db = new Database(path, { readonly: true })
  try {
    return db.prepare(sql).pluck().get()
  } finally {
    db.close()
  }
}
const status = () => get('SELECT status FROM protected_anime WHERE bgm_id=12909')
const work = () => get('SELECT name FROM anime WHERE bgm_id=12909')
try {
  run('A')
  process.env.DATA_DIR = root
  process.env.AUTH_SECRET = 'local-review-fixture'
  process.env.FEEDBACK_ADMIN_USER_IDS = '1'
  const { db: ledger } = await import('../server/db')
  await import('../server/cover-journal')
  const { default: auth, issueSession } = await import('../server/auth')
  const { Hono } = await import('hono')
  const app = new Hono()
  app.route('/auth', auth)
  app.get('/fixture', async (c) => {
    await issueSession(c, { uid: 1, username: 'owner', tv: 0 })
    return c.text('ok')
  })
  ledger.exec("INSERT INTO users(id,username,pass_hash,created_at) VALUES (1,'owner','unused','2026-01-01')")
  const cookie = (await app.request('/fixture')).headers.get('set-cookie')!.split(';')[0]
  const rows = () => reviewList(ledger) as { id: number; revision: number; decision: string }[]
  run('A', 19, false, '', '改译名')
  assert.equal(rows().length, 0)
  run('A')
  run('')
  assert.equal(status(), 'retained')
  assert.equal(get('SELECT name FROM anime_episode'), 'A')
  assert.equal(get('SELECT count(*) FROM anime'), 20)
  run('A！', 19, false, '2020-01-01', '新译名')
  assert.equal(status(), undefined)
  assert.equal(rows().length, 0)
  run('')
  run('B')
  const first = rows()[0]
  assert.equal(status(), 'conflict')
  assert.equal(work(), 'A！')
  assert.equal(get('SELECT name FROM anime_episode'), 'A！')
  assert.equal(get('SELECT relation_type FROM anime_relation'), 1)
  run('B')
  run('')
  run('B')
  assert.equal(rows().length, 1)
  assert.equal(decide(ledger, first.id, first.revision, 'same', 1), 0)
  const now = rows()[0]
  ledger.exec(`INSERT INTO tracks(user_id,bgm_id,status,title,episode,cover,cover_mime)
    VALUES (1,12909,'watching','A',7,'/api/tracks/12909/cover-file','image/png');
    INSERT INTO xifan_binding(bgm_id,xifan_id) VALUES(12909,77);
    INSERT INTO account_playback_bindings(user_id,bgm_id,source,source_id) VALUES(1,12909,'xifan','77');
    CREATE TABLE catalog_override(bgm_id INTEGER PRIMARY KEY,cover_mime TEXT);
    INSERT INTO catalog_override VALUES(12909,'image/png');
    CREATE TABLE catalog_external_watch(bgm_id INTEGER PRIMARY KEY);
    INSERT INTO catalog_external_watch VALUES(12909);
    CREATE TABLE catalog_watch_page_check(bgm_id INTEGER PRIMARY KEY REFERENCES catalog_external_watch(bgm_id));
    INSERT INTO catalog_watch_page_check VALUES(12909);`)
  const split = () =>
    app.request('/auth/admins/bgm', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ id: now.id, revision: now.revision, decision: 'different', expectedOwner: 1 }),
    })
  mkdirSync(join(root, 'catalog-covers'), { recursive: true })
  writeFileSync(join(root, 'covers', '1_12909'), 'track')
  const { withCoverFileLock } = await import('../server/cover-file-lock')
  await withCoverFileLock(1, 12909, async () => {
    const busy = await split()
    assert.equal(busy.status, 409)
    assert.match((await busy.json()).error, /封面正在更新/)
  })
  assert.equal((await split()).status, 409)
  assert.equal(work(), 'A！')
  assert.equal(rows()[0].decision, 'pending')
  writeFileSync(join(root, 'catalog-covers', '12909'), 'catalog')
  const response = await split()
  assert.equal(response.status, 200)
  const archive = (await response.json()).archiveId
  assert.equal(ledger.prepare('SELECT count(*) FROM cover_events WHERE bid=? AND sha IS NOT NULL').pluck().get(archive), 2)
  assert.ok(archive > 0 && archive !== 12909)
  assert.equal((await split()).status, 409)
  assert.equal(work(), 'B')
  assert.equal(get('SELECT name FROM anime WHERE bgm_id=' + archive), 'A！')
  assert.equal(get('SELECT count(*) FROM anime'), 21)
  assert.equal(get('SELECT name FROM anime_episode WHERE bgm_id=12909'), 'B')
  assert.equal(get('SELECT name FROM anime_episode WHERE bgm_id=' + archive), 'A！')
  assert.equal(get('SELECT relation_type FROM anime_relation WHERE related_subject_id=' + archive), 1)
  assert.equal(get('SELECT relation_type FROM anime_relation WHERE related_subject_id=12909'), 2)
  assert.equal(readFileSync(join(root, 'covers', '1_' + archive), 'utf8'), 'track')
  assert.equal(readFileSync(join(root, 'catalog-covers', String(archive)), 'utf8'), 'catalog')
  assert.equal(ledger.prepare('SELECT episode FROM tracks WHERE bgm_id=?').pluck().get(archive), 7)
  assert.equal(ledger.prepare('SELECT cover FROM tracks').pluck().get(), '/api/tracks/' + archive + '/cover-file')
  for (const table of [
    'catalog_override',
    'catalog_external_watch',
    'catalog_watch_page_check',
    'tracks',
    'account_playback_bindings',
    'xifan_binding',
  ])
    assert.equal(
      ledger
        .prepare('SELECT bgm_id FROM ' + table)
        .pluck()
        .get(),
      archive,
    )
  run('B')
  assert.equal(rows()[0].decision, 'different')
  assert.equal(work(), 'B')
  assert.equal(get('SELECT name FROM anime WHERE bgm_id=' + archive), 'A！')
  assert.equal(get('SELECT count(*) FROM anime'), 21)
  const { isProtectedAnime, searchAnime } = await import('../server/bgm/anime-index')
  assert.ok(isProtectedAnime(archive))
  assert.equal(isProtectedAnime(12909), false)
  assert.ok(searchAnime('A！').some((r) => r.bgmId === archive))
  assert.ok(searchAnime('B').some((r) => r.bgmId === 12909))
  console.log(
    'PASS split via admin API, rollback on missing cover, progress, covers, bindings, chapters, both works retained after rerun',
  )
  run('')
  run('C')
  assert.equal(rows().length, 2)
  const next = rows()[0]
  assert.equal(decide(ledger, next.id, next.revision, 'same', 1), 1)
  run('C')
  assert.equal(work(), 'C')
  assert.equal(status(), undefined)
  const before = readFileSync(path)
  const saved = rows()
  run('', 16, true)
  assert.deepEqual(readFileSync(path), before)
  assert.deepEqual(rows(), saved)
  copyFileSync(path + '.prev', path)
  const old = new Database(path, { readonly: true })
  replay(ledger, old)
  old.close()
  assert.deepEqual(rows(), saved)
  run('C')
  assert.equal(work(), 'C')
  run('C')
  assert.equal(status(), undefined)
  assert.equal(rows().length, 2)
  run('D')
  assert.equal(work(), 'C')
  assert.equal(rows().length, 3)
  assert.equal(status(), 'conflict')
  const last = rows()
  writeFileSync(path, 'broken')
  run('C', 19, true)
  assert.equal(readFileSync(path, 'utf8'), 'broken')
  assert.deepEqual(rows(), last)
  const a = { bgm_id: 12909, name: 'A', name_cn: '甲', date: '2020-05-01', eps: 1, summary: '', aliases: '[]' }
  assert.ok(mismatch(a, { ...a, date: '' }))
  assert.ok(mismatch(a, { ...a, date: '2021-05-01' }))
  assert.equal(mismatch(a, { ...a, name_cn: '乙' }), '')
  rmSync(path)
  ledger.exec('DELETE FROM bgm_reviews; DELETE FROM bgm_archives')
  const large = (count: number, skip: number) => {
    const input = Array.from({ length: count }, (_, i) => ({
      type: 2,
      id: i + 1,
      name: '作品' + i,
      date: '2000-01-01',
      name_cn: '译名' + count,
    })).slice(skip)
    writeFileSync(join(root, 's'), input.map((x) => JSON.stringify(x)).join('\n'))
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/build-bgm-index.ts', '--file', join(root, 's')], {
      encoding: 'utf8',
      env: { ...process.env, DATA_DIR: root },
    })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(get("SELECT v FROM meta WHERE k='weekly'"), String(count - skip))
    assert.equal(get('SELECT count(*) FROM anime'), count)
    assert.equal(get('SELECT count(*) FROM protected_anime'), skip)
    assert.equal(rows().length, 0)
    console.log('PASS weekly', count - skip, 'total', count, 'retained', skip, 'pending 0')
  }
  large(30170, 0)
  large(30270, 5)
  large(30270, 5)
  large(30270, 0)
  ledger.close()
  console.log(
    'PASS: retention, translation, episode, reverse relation, repeated conflict, decisions, stale review, bad dump, rollback, unreadable index',
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
