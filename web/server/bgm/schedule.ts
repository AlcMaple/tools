import type { CalendarWeekday } from './calendar'

// bangumi-data 的顶层 broadcast 是首个放送渠道的周期，不是各平台的上线时间
export function applySchedule(days: CalendarWeekday[], rows: unknown[]): void {
  const slots = new Map<number, { start: number; end?: number } | null>()
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !('sites' in row) || !Array.isArray(row.sites)
      || !('broadcast' in row) || typeof row.broadcast !== 'string') continue
    const id = Number(row.sites.find(s => s?.site === 'bangumi')?.id)
    const match = /^R\/(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\/P7D$/.exec(row.broadcast)
    if (!id || !match) continue
    const start = Date.parse(match[1])
    const end = 'end' in row && row.end ? Date.parse(String(row.end)) : undefined
    if (!Number.isFinite(start) || (end !== undefined && !(end >= start))) continue
    // 同一条目存在多份周播安排时不猜测哪一份适用
    slots.set(id, slots.has(id) ? null : { start, end })
  }
  for (const day of days) for (const item of day.items) {
    const slot = slots.get(item.id)
    if (slot) item.weekly = slot
  }
}
