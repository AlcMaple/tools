import { compareMetric, metric, isAnimeOrder, type AnimeOrder } from '../../shared/anime-order'
import type { Track } from '../api'
import { addedAtOf } from './TrackTimeline'

export type Season = 'winter' | 'spring' | 'summer' | 'autumn'
export type AirSeason = { year: number; season: Season | null; label: string; title: string }

const SEASON_NAME: Record<Season, string> = { winter: '冬', spring: '春', summer: '夏', autumn: '秋' }

// 按番剧季度惯例归季：1~3 月冬、4~6 春、7~9 夏、10~12 秋（2 月开播也算冬番）
export function airSeasonOf(airDate: string): AirSeason | null {
  const m = /^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/.exec(airDate)
  if (!m) return null
  const year = Number(m[1])
  const month = m[2] ? Number(m[2]) : 0
  if (!(month >= 1 && month <= 12)) return { year, season: null, label: String(year), title: `${year}年` }
  const season = (['winter', 'spring', 'summer', 'autumn'] as const)[Math.floor((month - 1) / 3)]
  const day = m[3] ? `${Number(m[3])}日` : ''
  return { year, season, label: SEASON_NAME[season], title: `${year}年${month}月${day}放送` }
}

export type TrackSort = 'today' | 'added' | 'added-asc' | AnimeOrder

export function trackOrder(saved: string | null): TrackSort {
  if (saved === 'added' || saved === 'added-asc') return saved
  if (saved === 'air-asc') return 'date-asc'
  if (saved === 'air-desc') return 'date'
  return isAnimeOrder(saved) ? saved : 'today'
}

export function sortTracks(list: Track[], sort: TrackSort): Track[] {
  // 网页快照按自增 id 倒序，流式响应按 indices 还原；同毫秒也有唯一顺序
  // createdAt 可被时间线调季覆盖，updatedAt 会随编辑改变，均不代表入库顺序
  if (sort === 'added') return list
  if (sort === 'added-asc') return [...list].reverse()
  if (sort === 'today') return [...list].sort((a, b) => addedAtOf(b) - addedAtOf(a))
  const asc = sort.endsWith('-asc')
  return list.map(t => ({ t, value: metric(sort, t.airDate, t.score, t.votes) }))
    .sort((a, b) => compareMetric(a.value, b.value, asc) || addedAtOf(a.t) - addedAtOf(b.t) || a.t.bgmId - b.t.bgmId)
    .map(row => row.t)
}
