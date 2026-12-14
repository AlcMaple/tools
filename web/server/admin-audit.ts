import { ADMIN_ACTIONS, type AdminAction, type AdminAuditEntry, type AdminAuditPage } from '../shared/admin-audit'
import { db } from './db'

// 保留操作当时的名称和编号；之后的改名、撤权、删除账号或重建番剧索引都不应改写历史
db.exec(`
  CREATE TABLE IF NOT EXISTS admin_audit (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL,
    actor_id INTEGER NOT NULL, actor_name TEXT NOT NULL,
    target_id TEXT NOT NULL, target_name TEXT NOT NULL, detail TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS admin_audit_time ON admin_audit(at);
  CREATE INDEX IF NOT EXISTS admin_audit_action ON admin_audit(action, id);
`)

const insert = db.prepare(`INSERT INTO admin_audit (at, action, actor_id, actor_name, target_id, target_name, detail)
  VALUES (?, ?, ?, (SELECT username FROM users WHERE id = ?), ?, ?, ?)`)

export function recordAdminAction(actor: number, action: AdminAction, targetId: number | string, targetName: string, detail = ''): void {
  insert.run(Date.now(), action, actor, actor, String(targetId), targetName, detail)
}

export function changedEpisodes(before: Record<string, string>, after: Record<string, string>): string {
  const episodes = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(key => before[key] !== after[key]).map(Number).sort((a, b) => a - b)
  if (!episodes.length) return ''
  const ranges: [number, number][] = []
  for (const n of episodes) {
    const last = ranges.at(-1)
    if (last && last[1] + 1 === n) last[1] = n
    else ranges.push([n, n])
  }
  const sample = ranges.slice(0, 6).map(([a, b]) => a === b ? a : `${a}–${b}`).join('、')
  return `第 ${sample} 集${ranges.length > 6 ? `等 ${episodes.length} 集` : ''}`
}

export class AuditFilterError extends Error {}

const PAGE_SIZE = 40

export function listAdminActions(query: Record<string, string>): AdminAuditPage {
  const conditions: string[] = []
  const args: (number | string)[] = []
  const integer = (value: string, minute: boolean): number => {
    const n = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || (minute ? n % 60_000 !== 0 || n > 8.64e15 : n < 1)) {
      throw new AuditFilterError(minute ? '时间范围须精确到分钟' : '日志页码无效')
    }
    return n
  }
  if (query.action !== undefined) {
    if (!Object.hasOwn(ADMIN_ACTIONS, query.action)) throw new AuditFilterError('操作类型无效')
    conditions.push('action = ?')
    args.push(query.action)
  }
  const from = query.from === undefined ? undefined : integer(query.from, true)
  const to = query.to === undefined ? undefined : integer(query.to, true)
  if (from !== undefined && to !== undefined && from > to) throw new AuditFilterError('开始时间晚于结束时间')
  if (from !== undefined) { conditions.push('at >= ?'); args.push(from) }
  // 结束分钟也包含在内，例如 14:30 能查到 14:30:59.999，但查不到 14:31:00
  if (to !== undefined) { conditions.push('at < ?'); args.push(to + 60_000) }
  if (query.before !== undefined) { conditions.push('id < ?'); args.push(integer(query.before, false)) }
  const q = query.q?.trim()
  if (q) {
    if (q.length > 100) throw new AuditFilterError('关键词最多 100 字')
    const actions = Object.entries(ADMIN_ACTIONS).filter(([, label]) => label.includes(q)).map(([key]) => key)
    conditions.push(`(instr(lower(actor_name), lower(?)) OR instr(lower(target_name), lower(?))
      OR instr(lower(detail), lower(?)) OR target_id = ? OR CAST(actor_id AS TEXT) = ?
      OR action IN (SELECT value FROM json_each(?)))`)
    args.push(q, q, q, q.replace(/^#/, ''), q.replace(/^#/, ''), JSON.stringify(actions))
  }
  const rows = db.prepare<(number | string)[], AdminAuditEntry>(`SELECT id, at, action, actor_id AS actorId, actor_name AS actorName,
    target_id AS targetId, target_name AS targetName, detail FROM admin_audit
    ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''} ORDER BY id DESC LIMIT ${PAGE_SIZE + 1}`).all(...args)
  const items = rows.slice(0, PAGE_SIZE)
  return { items, next: rows.length > items.length ? items[items.length - 1].id : null }
}
