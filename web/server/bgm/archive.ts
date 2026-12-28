import { createHash } from 'node:crypto'
import { hasActiveCoverWrite } from '../cover-file-lock'
import Database from 'better-sqlite3'
import { constants, copyFileSync, existsSync, linkSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ARCHIVE_START } from '../../shared/archive-id'
import { dataDir, coversDir } from '../data-dir'
import { identity, replay, type Work } from './reviews'

type DB = Database.Database
type Review = { id: number; subject: number; fingerprint: string; original: string; candidate: string }
type Snapshot = { work: Work; episodes: Record<string, unknown>[]; relations: Record<string, number>[] }
const path = join(dataDir, 'bgm_index.db')
const staged = path + '.split'
const before = path + '.before-split'
const has = (db: DB, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)

// 仅在持有业务库写锁时处理。崩溃在换库和事务提交之间时，以业务库的提交结果为准
export function recoverSplit(db: DB) {
  if (!existsSync(before)) return
  const current = new Database(path, { readonly: true, fileMustExist: true })
  let archive: number
  try {
    archive = Number(current.prepare("SELECT v FROM meta WHERE k='last_split'").pluck().get())
  } finally {
    current.close()
  }
  if (archive && db.prepare('SELECT 1 FROM bgm_archives WHERE archive_id=?').get(archive)) {
    // 拆分之前的单独索引已不再与迁移后的追番主键匹配
    rmSync(path + '.prev.tmp', { force: true })
    linkSync(path, path + '.prev.tmp')
    renameSync(path + '.prev.tmp', path + '.prev')
    rmSync(before)
  } else {
    renameSync(before, path)
    rmSync(before, { force: true })
  }
}

function migrate(db: DB, from: number, to: number, actor: number, files: [string, string][]) {
  db.pragma('defer_foreign_keys = ON')
  const copy = (dir: string, prefix: string) => {
    const source = join(dir, prefix + from),
      target = join(dir, prefix + to)
    if (existsSync(target)) throw Error('目标封面已存在，未覆盖 ' + target)
    copyFileSync(source, target, constants.COPYFILE_EXCL)
    files.push([source, target])
    if (has(db, 'cover_events')) {
      const owner = Number(prefix.split('_')[0])
      const bytes = readFileSync(target)
      const sha = createHash('sha256').update(bytes).digest('hex')
      const event = db.prepare('INSERT INTO cover_events(at,uid,bid,actor,action,title,sha,size,old_sha,old_size) VALUES(?,?,?,?,?,?,?,?,?,?)')
      const title = String(db.prepare('SELECT title FROM cover_inventory WHERE uid=? AND bid=?').pluck().get(owner,from) || '')
      event.run(Date.now(),owner,from,actor,'拆分至 #'+to,title,null,null,sha,bytes.length)
      event.run(Date.now(),owner,to,actor,'拆分自 #'+from,title,sha,bytes.length,null,null)
    }
  }
  if (has(db, 'tracks')) {
    for (const r of db
      .prepare<[number], { user_id: number }>("SELECT user_id FROM tracks WHERE bgm_id=? AND cover_mime<>''")
      .all(from))
      copy(coversDir, r.user_id + '_')
    db.prepare(
      `UPDATE users SET tracks_rev=tracks_rev+1, tracks_view_rev=tracks_view_rev+1, playback_rev=playback_rev+1
      WHERE id IN (SELECT user_id FROM tracks WHERE bgm_id=?)`,
    ).run(from)
    db.prepare(
      `UPDATE tracks SET bgm_id=?, updated_at=MAX(updated_at+1,?), cover=CASE WHEN cover_mime<>'' THEN ? ELSE cover END WHERE bgm_id=?`,
    ).run(to, Date.now(), `/api/tracks/${to}/cover-file`, from)
  }
  if (
    has(db, 'catalog_override') &&
    db.prepare("SELECT 1 FROM catalog_override WHERE bgm_id=? AND cover_mime<>''").get(from)
  )
    copy(join(dataDir, 'catalog-covers'), '')
  for (const table of [
    'anime_cover',
    'catalog_override',
    'catalog_cover_updates',
    'catalog_external_watch',
    'catalog_watch_page_check',
    'xifan_binding',
    'girigiri_binding',
    'account_playback_bindings',
    'good_episode_receipts',
    'review_contents',
    'review_drafts',
    'desktop_library_track_deletes',
    'agent_actions',
    'agent_playback_actions',
  ]) {
    if (has(db, table)) db.prepare(`UPDATE ${table} SET bgm_id=? WHERE bgm_id=?`).run(to, from)
  }
  if (has(db, 'account_playback_bindings'))
    db.prepare(
      'UPDATE users SET playback_rev=playback_rev+1 WHERE id IN (SELECT user_id FROM account_playback_bindings WHERE bgm_id=?)',
    ).run(to)
  if (has(db, 'agent_sessions'))
    db.prepare('UPDATE agent_sessions SET current_bgm_id=? WHERE current_bgm_id=?').run(to, from)
  if (has(db, 'bgm_search_additions')) db.prepare('DELETE FROM bgm_search_additions WHERE bgm_id=?').run(from)
  if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('作品关联校验失败')
}

function separate(index: DB, review: Review, archive: number) {
  const id = review.subject
  const a = index.prepare<[number], Work>('SELECT * FROM anime WHERE bgm_id=?').get(id)
  const b = JSON.parse(review.candidate) as Snapshot
  if (
    !a ||
    identity(a) !== identity(JSON.parse(review.original).work) ||
    b.work.bgm_id !== id ||
    identity(b.work) !== review.fingerprint
  )
    throw Error('原作已变化，请重新核对')
  index.prepare('UPDATE anime SET bgm_id=? WHERE bgm_id=?').run(archive, id)
  index.prepare('UPDATE anime_episode SET bgm_id=? WHERE bgm_id=?').run(archive, id)
  index.prepare('DELETE FROM protected_anime WHERE bgm_id=?').run(id)
  index.prepare("INSERT INTO protected_anime VALUES (?,'archived')").run(archive)
  const insert = (table: string, rows: object[]) => {
    if (!rows.length) return
    const columns = index
      .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
      .all()
      .map((r) => r.name)
    const stmt = index.prepare(`INSERT INTO ${table} VALUES (${columns.map((k) => '@' + k).join(',')})`)
    for (const row of rows) stmt.run(row)
  }
  insert('anime', [b.work])
  insert('anime_episode', b.episodes)
  if (has(index, 'anime_relation')) {
    for (const field of ['subject_id', 'related_subject_id'])
      index.prepare(`UPDATE anime_relation SET ${field}=? WHERE ${field}=?`).run(archive, id)
    const blocked = index.prepare('SELECT 1 FROM protected_anime WHERE bgm_id=?')
    insert(
      'anime_relation',
      b.relations.filter((r) => !blocked.get(r.subject_id) && !blocked.get(r.related_subject_id)),
    )
  }
  index.prepare('DELETE FROM review_events WHERE subject=?').run(id)
  const meta = index.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)')
  meta.run('last_split', String(archive))
  meta.run('built_at', String(Date.now()))
  for (const [key, query] of [
    ['count', 'anime'],
    ['eps_count', 'anime WHERE eps>0'],
    ['relation_count', 'anime_relation'],
    ['conflicts', "protected_anime WHERE status='conflict'"],
  ]) {
    if (key !== 'relation_count' || has(index, 'anime_relation'))
      meta.run(
        key,
        String(
          index
            .prepare('SELECT count(*) FROM ' + query)
            .pluck()
            .get(),
        ),
      )
  }
}

export function splitReview(db: DB, id: number, revision: number, uid: number) {
  const files: [string, string][] = []
  let swapped = false
  try {
    const result = db
      .transaction(() => {
        recoverSplit(db)
        const review = db
          .prepare<[number, number], Review>("SELECT * FROM bgm_reviews WHERE id=? AND revision=? AND decision='pending'")
          .get(id, revision)
        if (!review) return 0
        if (hasActiveCoverWrite(review.subject)) throw Error('封面正在更新，请完成后再拆分')
        const archive = ARCHIVE_START + id
        if (!Number.isSafeInteger(archive)) throw Error('内部编号超出范围')
        copyFileSync(path, staged)
        const index = new Database(staged, { fileMustExist: true })
        try {
          replay(db, index)
          if (!db.prepare('SELECT 1 FROM bgm_reviews WHERE id=? AND revision=?').get(id, revision)) return 0
          index.transaction(() => separate(index, review, archive))()
          if (index.pragma('quick_check', { simple: true }) !== 'ok') throw Error('拆分索引校验失败')
        } finally {
          index.close()
        }
        if (db.prepare('SELECT 1 FROM bgm_archives WHERE archive_id=?').get(archive)) throw Error('内部编号已存在')
        migrate(db, review.subject, archive, uid, files)
        db.prepare('INSERT INTO bgm_archives VALUES (?,?,?)').run(id, review.subject, archive)
        db.prepare("UPDATE bgm_reviews SET decision='different',reviewer=?,reviewed=?,revision=revision+1 WHERE id=?").run(
          uid,
          Date.now(),
          id,
        )
        // 同一外部编号下一次再发生复用时，不能继承这次拆分之前的决定
        db.prepare(
          "UPDATE bgm_reviews SET fingerprint='closed:' || id,revision=revision+1 WHERE subject=? AND decision!='pending' AND fingerprint NOT LIKE 'closed:%'",
        ).run(review.subject)
        db.prepare("UPDATE bgm_reviews SET original=?,revision=revision+1 WHERE subject=? AND decision='pending'").run(
          review.candidate,
          review.subject,
        )
        linkSync(path, before)
        renameSync(staged, path)
        swapped = true
        return archive
      })
      .immediate()
    if (result) {
      try {
        db.transaction(() => {
          recoverSplit(db)
          for (const [file] of files) rmSync(file, { force: true })
        }).immediate()
      } catch (error) {
        console.error('[bgm] 拆分已提交，旧文件清理失败', error)
      }
    }
    return result
  } catch (error) {
    if (!db.prepare('SELECT 1 FROM bgm_archives WHERE review_id=?').get(id)) {
      if (swapped) renameSync(before, path)
      for (const [, file] of files) rmSync(file, { force: true })
    }
    throw error
  } finally {
    rmSync(staged, { force: true })
  }
}
