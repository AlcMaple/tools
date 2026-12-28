import { CoverImage } from './CoverImage'
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { isSharedAnimeId } from '../shared/shared-anime'
import { coverImageProps, type AnimeHit } from './api'

export function useAnimeSearchDebounce(query: string, enabled: boolean, search: (keyword: string) => void): void {
  const latest = useRef(search)
  useLayoutEffect(() => { latest.current = search }, [search])
  useEffect(() => {
    if (!enabled) return
    const keyword = query.trim()
    if (!keyword) {
      latest.current('')
      return
    }
    const timer = window.setTimeout(() => latest.current(keyword), 300)
    return () => window.clearTimeout(timer)
  }, [query, enabled])
}

function resultYear(hit: AnimeHit): number | null {
  const year = /^\d{4}/.exec(hit.date)?.[0]
  return year && Number(year) > 0 ? Number(year) : null
}

export function sortAnimeSearchHits<T extends AnimeHit>(hits: readonly T[]): T[] {
  return [...hits].sort((a, b) => (resultYear(b) ?? Number.MAX_SAFE_INTEGER) - (resultYear(a) ?? Number.MAX_SAFE_INTEGER))
}

export function AnimeSearchResultRow({ hit, children, className = 'sugg-item add-hit', fullDate = false }: {
  hit: AnimeHit
  children: ReactNode
  className?: string
  fullDate?: boolean
}): JSX.Element {
  const year = resultYear(hit)
  const subtitle = [
    hit.nameCn && hit.name !== hit.nameCn ? hit.name : '',
    year ? fullDate ? hit.date : `${year}年` : '',
    hit.score > 0 ? `★ ${hit.score.toFixed(1)}` : '',
    isSharedAnimeId(hit.bgmId) ? '用户补充' : '',
  ].filter(Boolean).join(' · ')

  return <div className={className}>
    <div className="add-hit-main">
      {hit.cover && <CoverImage className="add-hit-cover" alt="" loading="lazy" fetchPriority="high" {...coverImageProps(hit.cover, hit.bgmId)} />}
      <div className="add-hit-text">
        <div className="add-hit-title">{hit.nameCn || hit.name}</div>
        {subtitle && <div className="add-hit-sub">{subtitle}</div>}
      </div>
    </div>
    <div className="add-hit-acts">{children}</div>
  </div>
}
