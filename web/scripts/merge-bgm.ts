import { recoverSplit } from '../server/bgm/archive'
import { ARCHIVE_START } from '../shared/archive-id'
import Database from 'better-sqlite3'
import { statSync, renameSync, linkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../server/data-dir'
import { identity, initReviews, mismatch, replay, type Work } from '../server/bgm/reviews'

type DB = Database.Database
const scalar = (db: DB, sql: string) => Number(db.prepare(sql).pluck().get())
const table = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
function snapshot(db: DB, work: Work) {
  const id = work.bgm_id
  return JSON.stringify({
    work,
    episodes: table(db, 'anime_episode')
      ? db.prepare('SELECT * FROM anime_episode WHERE bgm_id=? ORDER BY episode_id').all(id)
      : [],
    relations: table(db, 'anime_relation')
      ? db
          .prepare(
            'SELECT * FROM anime_relation WHERE subject_id=? OR related_subject_id=? ORDER BY subject_id,relation_type,related_subject_id',
          )
          .all(id, id)
      : [],
  })
}

export function publish(db: DB, tmp: string, path: string, start: number | undefined) {
  const weekly = scalar(db, 'SELECT count(*) FROM anime')
  if (!weekly) throw Error('周档没有有效动画')
  const old = statSync(path, { throwIfNoEntry: false }) ? new Database(path, { readonly: true, fileMustExist: true }) : null
  try {
    const total = old ? scalar(old, 'SELECT count(*) FROM anime') : 0
    if (old) {
      const baseline = Number(old.prepare("SELECT v FROM meta WHERE k='weekly'").pluck().get() ?? total)
      if (!total || !Number.isSafeInteger(baseline) || baseline <= 0 || weekly * 10 < baseline * 9)
        throw Error(`周档条数骤降或旧库计数异常：本周 ${weekly}，上次 ${baseline}`)
      if (old.pragma('quick_check', { simple: true }) !== 'ok') throw Error('旧索引完整性检查失败')
      db.prepare('ATTACH DATABASE ? AS prior').run(path)
    }
    const ledger = new Database(join(dataDir, 'web.db'))
    try {
      initReviews(ledger)
      return ledger
        .transaction(() => {
          recoverSplit(ledger)
          if (statSync(path, { throwIfNoEntry: false })?.ino !== start) throw Error('已有其他同步切换索引，请重新构建')
          for (const row of ledger.prepare<[], { archive_id: number }>('SELECT archive_id FROM bgm_archives').all()) {
            if (!old?.prepare('SELECT 1 FROM anime WHERE bgm_id=?').get(row.archive_id))
              throw Error('旧索引缺少已归档作品 ' + row.archive_id)
          }
          replay(ledger, old)
          const seen = Math.max(Date.now(), scalar(ledger, 'SELECT coalesce(max(last_seen),0)+1 FROM bgm_reviews'))
          db.exec(`CREATE TABLE review_events(subject INTEGER PRIMARY KEY,fingerprint TEXT,original TEXT,candidate TEXT,reason TEXT,seen INTEGER);
          CREATE TABLE protected_anime(bgm_id INTEGER PRIMARY KEY,status TEXT NOT NULL);
          CREATE TEMP TABLE incoming AS SELECT bgm_id FROM anime;
          CREATE UNIQUE INDEX incoming_id ON incoming(bgm_id)`)
          let added = weekly,
            missing = 0
          if (old) {
            added = scalar(db, 'SELECT count(*) FROM incoming WHERE bgm_id NOT IN (SELECT bgm_id FROM prior.anime)')
            db.exec(
              "INSERT INTO protected_anime SELECT bgm_id,'retained' FROM prior.anime WHERE bgm_id NOT IN (SELECT bgm_id FROM incoming)",
            )
            db.prepare("UPDATE protected_anime SET status='archived' WHERE bgm_id>=?").run(ARCHIVE_START)
            missing = scalar(db, "SELECT count(*) FROM protected_anime WHERE status='retained'")
            const check = new Map<number, string>()
            if (table(old, 'protected_anime')) {
              for (const r of old.prepare<[], { bgm_id: number; status: string }>('SELECT * FROM protected_anime').all())
                if (r.status !== 'archived') check.set(r.bgm_id, r.status)
            }
            for (const r of ledger.prepare<[], { subject: number }>('SELECT DISTINCT subject FROM bgm_reviews').all())
              if (!check.has(r.subject)) check.set(r.subject, 'reviewed')
            const lookup = (h: DB) => h.prepare<[number], Work>('SELECT * FROM anime WHERE bgm_id=?')
            const before = lookup(old),
              after = lookup(db)
            const protect = db.prepare("INSERT OR REPLACE INTO protected_anime VALUES (?,'conflict')")
            const event = db.prepare('INSERT INTO review_events VALUES (?,?,?,?,?,?)')
            const decision = ledger.prepare('SELECT decision FROM bgm_reviews WHERE subject=? AND fingerprint=?').pluck()
            for (const [id, status] of check) {
              const a = before.get(id),
                b = after.get(id)
              if (!a) throw Error('缺少冲突原作 ' + id)
              if (!b) {
                if (ledger.prepare("SELECT 1 FROM bgm_reviews WHERE subject=? AND decision='pending'").get(id))
                  protect.run(id)
                continue
              }
              const key = identity(b)
              const result = decision.get(id, key)
              if (!result && status === 'reviewed' && identity(a) === key) continue
              const reason = mismatch(a, b)
              const locked =
                status !== 'retained' &&
                ledger.prepare("SELECT 1 FROM bgm_reviews WHERE subject=? AND decision='pending'").get(id)
              if (!result && !locked && !reason) continue
              event.run(id, key, snapshot(old, a), snapshot(db, b), reason || '已有冲突，需核对回归版本', seen)
              if (result !== 'same') protect.run(id)
            }
            const ids = 'SELECT bgm_id FROM protected_anime'
            const edge = `subject_id IN (${ids}) OR related_subject_id IN (${ids})`
            const fields = db
              .prepare<[], { name: string }>('PRAGMA prior.table_info(anime)')
              .all()
              .map((r) => r.name)
            if (fields.some((f) => !/^\w+$/.test(f))) throw Error('旧索引列名异常')
            const cols = fields.join(',')
            db.exec(`DELETE FROM anime WHERE bgm_id IN (${ids});
            INSERT INTO anime (${cols}) SELECT ${cols} FROM prior.anime WHERE bgm_id IN (${ids});
            DELETE FROM anime_episode WHERE bgm_id IN (${ids});`)
            if (table(old, 'anime_episode'))
              db.exec(`INSERT INTO anime_episode SELECT * FROM prior.anime_episode WHERE bgm_id IN (${ids})`)
            if (
              scalar(db, 'SELECT count(*) FROM protected_anime') &&
              !table(db, 'anime_relation') &&
              table(old, 'anime_relation')
            )
              db.exec('CREATE TABLE anime_relation AS SELECT * FROM prior.anime_relation WHERE 0')
            if (table(db, 'anime_relation')) db.exec(`DELETE FROM anime_relation WHERE ${edge}`)
            if (table(db, 'anime_relation') && table(old, 'anime_relation'))
              db.exec(`INSERT INTO anime_relation SELECT * FROM prior.anime_relation WHERE ${edge}`)
            if (db.prepare('SELECT bgm_id FROM prior.anime EXCEPT SELECT bgm_id FROM anime').get()) throw Error('旧 ID 丢失')
            for (const [name, columns, where] of [
              ['anime', cols, 'bgm_id IN (' + ids + ')'],
              ['anime_episode', '*', 'bgm_id IN (' + ids + ')'],
              ['anime_relation', '*', edge],
            ]) {
              if (!table(old, name) || !table(db, name)) continue
              const prior = `SELECT ${columns} FROM prior.${name} WHERE ${where}`
              const current = `SELECT ${columns} FROM main.${name} WHERE ${where}`
              if (
                db.prepare(`${prior} EXCEPT ${current}`).get() ||
                db.prepare(`${current} EXCEPT ${prior}`).get() ||
                scalar(db, `SELECT count(*) FROM (${prior})`) !== scalar(db, `SELECT count(*) FROM (${current})`)
              )
                throw Error('历史资料校验失败 ' + name)
            }
          }
          const count = scalar(db, 'SELECT count(*) FROM anime')
          if (
            count !== total + added ||
            db.prepare('SELECT bgm_id FROM incoming EXCEPT SELECT bgm_id FROM anime').get() ||
            db.pragma('quick_check', { simple: true }) !== 'ok'
          )
            throw Error('合并后索引校验失败')
          const conflicts = scalar(db, "SELECT count(*) FROM protected_anime WHERE status='conflict'")
          replay(ledger, db)
          const pending = scalar(ledger, "SELECT count(*) FROM bgm_reviews WHERE decision='pending'")
          const stats = {
            weekly,
            added,
            missing,
            conflicts,
            pending,
            count,
            built_at: seen,
            eps_count: scalar(db, 'SELECT count(*) FROM anime WHERE eps>0'),
            relation_count: table(db, 'anime_relation') ? scalar(db, 'SELECT count(*) FROM anime_relation') : 0,
          }
          for (const [k, v] of Object.entries(stats))
            db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(k, String(v))
          db.close()
          if (old) {
            const prev = path + '.prev'
            rmSync(prev + '.tmp', { force: true })
            linkSync(path, prev + '.tmp')
            renameSync(prev + '.tmp', prev)
          }
          renameSync(tmp, path)
          console.log('BGM 周档合并', stats)
          return stats
        })
        .immediate()
    } finally {
      ledger.close()
    }
  } finally {
    old?.close()
  }
}
