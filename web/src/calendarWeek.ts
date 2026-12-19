import type { CalendarItem, CalendarWeekday } from './api'

const DAY = 86_400_000
const OFFSET = 8 * 3_600_000

export function calendarWeek(now: number) {
  const local = new Date(now + OFFSET)
  const today = local.getUTCDay() || 7
  const monday = local.setUTCHours(0, 0, 0, 0) - (today - 1) * DAY
  return { today, start: monday - OFFSET }
}

export type Airing = CalendarItem & { time?: string; nextDay?: boolean }

function airing(item: CalendarItem, dayStart: number): Airing {
  const slot = item.weekly
  if (!slot || !Number.isFinite(slot.start)) return item
  // 以 BGM 分区当天的零点为起点，周日的深夜档可落到下周一
  const week = 7 * DAY
  const at = slot.start + Math.ceil((dayStart - slot.start) / week) * week
  const elapsed = at - dayStart
  // 相差两天以上是排期冲突，不能当作深夜档
  if (elapsed >= 2 * DAY || at < slot.start || (slot.end !== undefined && at > slot.end)) return item
  return { ...item, time: new Date(at + OFFSET).toISOString().slice(11, 16), nextDay: elapsed >= DAY }
}

function sortKey(item: Airing): string {
  if (!item.time) return '2'
  return (item.nextDay ? '1' : '0') + item.time
}

export function arrangeWeek(days: CalendarWeekday[], start: number) {
  return days.map(day => {
    const dayStart = start + (day.id - 1) * DAY
    const items = day.items.map(item => airing(item, dayStart))
    items.sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
    return { ...day, items }
  })
}
