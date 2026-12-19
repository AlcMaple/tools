// 无后缀的降序值兼容旧目录书签
export const orders = ['date', 'date-asc', 'votes', 'votes-asc', 'score', 'score-asc'] as const
export type AnimeOrder = typeof orders[number]
export function isAnimeOrder(value: unknown): value is AnimeOrder {
  return orders.some(order => order === value)
}

export function premiere(date: string): string {
  return /^[1-9]\d{3}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?/.exec(date)?.[0] ?? ''
}

export function metric(order: AnimeOrder, date: string, score: number, votes = 0): string | number {
  if (order.startsWith('date')) return premiere(date)
  const n = order.startsWith('votes') ? votes : score
  return n > 0 ? n : 0
}

export function compareMetric(a: string | number, b: string | number, ascending: boolean): number {
  if (!a || !b) return Number(!a) - Number(!b)
  return a === b ? 0 : (a < b ? -1 : 1) * (ascending ? 1 : -1)
}
