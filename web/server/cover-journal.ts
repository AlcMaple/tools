import { createHash } from 'node:crypto'
import { db } from './db'

db.exec(`
 CREATE TABLE IF NOT EXISTS cover_events (
   seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, uid INTEGER NOT NULL, bid INTEGER NOT NULL,
   actor INTEGER, action TEXT NOT NULL, title TEXT NOT NULL, sha TEXT, size INTEGER,
   old_sha TEXT, old_size INTEGER
 );
 CREATE INDEX IF NOT EXISTS cover_events_owner ON cover_events(uid,bid,seq);
 CREATE TABLE IF NOT EXISTS cover_check (id INTEGER PRIMARY KEY, report TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS cover_inventory (
   uid INTEGER, bid INTEGER, title TEXT, name TEXT, expected INTEGER, bad INTEGER, missing INTEGER,
   size INTEGER, payload TEXT, PRIMARY KEY(uid,bid)
 );
`)

export const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const latest = db.prepare<[number, number], { sha: string | null; size: number | null }>(
  'SELECT sha,size FROM cover_events WHERE uid=? AND bid=? ORDER BY seq DESC LIMIT 1',
)
const baseline = db.prepare<[number, number], { sha: string | null; size: number | null }>(
  "SELECT json_extract(payload,'$.trusted') sha, json_extract(payload,'$.trustedSize') size FROM cover_inventory WHERE uid=? AND bid=?",
)

// 只从已提交的写入或可信检查点取得前值，避免把盘上未经记录的替换认作历史
export function coverChange(uid: number, bid: number, actor: number, action: string, title: string, bytes?: Uint8Array) {
  const prior = latest.get(uid, bid) ?? baseline.get(uid, bid)
  db.prepare('INSERT INTO cover_events(at,uid,bid,actor,action,title,sha,size,old_sha,old_size) VALUES(?,?,?,?,?,?,?,?,?,?)').run(
    Date.now(),
    uid,
    bid,
    actor,
    action,
    title,
    bytes ? digest(bytes) : null,
    bytes?.length ?? null,
    prior?.sha ?? null,
    prior?.size ?? null,
  )
}
