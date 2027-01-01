import { createHash } from 'node:crypto'
import { db } from '../db'

export type CalendarRequester = { admin: true } | { admin: false; uid: number | null; ip: string }

const day = 24 * 60 * 60_000
const recent = db.prepare<[number], { at: number; kind: string; uid: number | null; ip: string | null }>(
  'SELECT at, kind, uid, ip FROM calendar_requests WHERE at > ? ORDER BY at DESC',
)
const prune = db.prepare('DELETE FROM calendar_requests WHERE at <= ?')
const insert = db.prepare('INSERT INTO calendar_requests (at, kind, uid, ip) VALUES (?, ?, ?, ?)')

// 先占额度再联网，失败和服务重启都不能绕过冷却，未获额度的访问不留记录
const reserve = db.transaction((user: CalendarRequester | undefined, updated: number, now: number) => {
  const rows = recent.all(now - day)
  const last = Math.max(updated, rows[0]?.at ?? 0)
  if (now - last < (user?.admin ? 5 : 30) * 60_000) return false
  if (user && !user.admin) {
    const ip = createHash('sha256').update(user.ip).digest('hex')
    const ordinary = rows.filter(row => row.kind === 'manual')
    if (ordinary.length >= 12 || ordinary.filter(row => row.ip === ip).length >= 4 ||
        (user.uid !== null && ordinary.filter(row => row.uid === user.uid).length >= 2)) return false
    insert.run(now, 'manual', user.uid, ip)
  } else {
    insert.run(now, user ? 'admin' : 'regular', null, null)
  }
  prune.run(now - day)
  return true
})

export function reserveCalendarRequest(user: CalendarRequester | undefined, updated: number, now: number): boolean {
  return reserve.immediate(user, updated, now)
}
