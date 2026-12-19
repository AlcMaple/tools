import type { Database } from 'better-sqlite3'

export interface Work {
  bgm_id: number
  name: string
  name_cn: string
  aliases: string
  date: string
  eps: number
  summary: string
}

const clean = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}]/gu, '')
const names = (w: Work) =>
  new Set([w.name, w.name_cn, ...(JSON.parse(w.aliases || '[]') as string[])].map(clean).filter(Boolean))
const date = (s: string) => s.trim().replace(/(-00)+$/, '')

export function identity(w: Work) {
  const original = clean(w.name)
  return JSON.stringify([original, date(w.date), original && date(w.date) ? null : [...names(w)].sort()])
}

export function mismatch(a: Work, b: Work) {
  const x = clean(a.name),
    y = clean(b.name),
    d = date(a.date),
    e = date(b.date)
  if (x && y && x !== y) return '原名或作品版本不同'
  if (d && e && !d.startsWith(e) && !e.startsWith(d)) return '首播日期矛盾'
  const valid = (s: string) =>
    /^\d{4}-(0[1-9]|1[012])(-\d\d)?$/.test(s) &&
    (s.length === 7 || (Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s)))
  if (!valid(d) || !valid(e)) return '首播日期不足以确认'
  const full = d.length === 10 && e.length === 10
  const right = names(b)
  const both = [...names(a)].filter((n) => right.has(n))
  if (x && y && (full || both.length >= 2)) return ''
  if (full && (x || y) && both.includes(x || y) && both.length >= 2) return ''
  return '名称证据不足'
}

export function initReviews(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS bgm_reviews (
    id INTEGER PRIMARY KEY, subject INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    original TEXT NOT NULL, candidate TEXT NOT NULL, reason TEXT NOT NULL,
    first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
    decision TEXT NOT NULL DEFAULT 'pending', reviewer INTEGER, reviewed INTEGER,
    revision INTEGER NOT NULL DEFAULT 1, UNIQUE(subject,fingerprint));
    CREATE TABLE IF NOT EXISTS bgm_archives(review_id INTEGER PRIMARY KEY,subject INTEGER NOT NULL,archive_id INTEGER NOT NULL UNIQUE)`)
}

// 换库后进程即使在业务库提交前退出，也能从已生效的索引重放；旧批次不得覆盖新决定
export function replay(db: Database, index: Database | null) {
  if (!index?.prepare("SELECT 1 FROM sqlite_master WHERE name='review_events'").get()) return
  const add = db.prepare(`INSERT INTO bgm_reviews(subject,fingerprint,original,candidate,reason,first_seen,last_seen)
    VALUES (@subject,@fingerprint,@original,@candidate,@reason,@seen,@seen)
    ON CONFLICT(subject,fingerprint) DO UPDATE SET candidate=excluded.candidate,
    last_seen=excluded.last_seen,revision=revision+1 WHERE excluded.last_seen>last_seen`)
  for (const row of index.prepare('SELECT * FROM review_events').iterate()) add.run(row)
}

export function reviewList(db: Database) {
  return db
    .prepare(
      `SELECT id, subject, fingerprint LIKE 'closed:%' AS closed, (SELECT archive_id FROM bgm_archives WHERE review_id=id) AS archive_id, reason, first_seen, last_seen, decision, revision,
    json_extract(original,'$.work') AS original, json_extract(candidate,'$.work') AS candidate
    FROM bgm_reviews ORDER BY decision='pending' DESC,first_seen DESC,id`,
    )
    .all()
}

export function decide(db: Database, id: number, revision: number, decision: string, uid: number) {
  return db
    .prepare(
      `UPDATE bgm_reviews SET decision=?,reviewer=?,reviewed=?,revision=revision+1
    WHERE id=? AND revision=? AND decision!='different' AND fingerprint NOT LIKE 'closed:%'`,
    )
    .run(decision, uid, Date.now(), id, revision).changes
}
