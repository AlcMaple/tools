import { useLayoutEffect, useRef, useState } from 'react'
import type { CatalogFilters } from '../shared/catalog-position'
import { fetchCatalog, type CatalogItem } from './api'
import { AnimeSearchResultRow, sortAnimeSearchHits, useAnimeSearchDebounce } from './AnimeSearchResults'
import { CatalogDialog } from './CatalogDialog'
import { Ic, Spinner } from './SketchIcon'

export function CatalogLocateDialog({ filters, missingCovers, query, trigger, onLocate, onClose, failureReason }: {
  filters: CatalogFilters
  missingCovers: boolean
  query: string
  trigger: HTMLButtonElement
  onLocate: (id: number, signal: AbortSignal) => Promise<void>
  onClose: () => void
  failureReason: (error: unknown) => string
}): JSX.Element {
  const [value, setValue] = useState(query.slice(0, 80))
  const [results, setResults] = useState<CatalogItem[] | null>(null)
  const [busy, setBusy] = useState<'search' | 'locate' | null>(null)
  const [error, setError] = useState('')
  const [composing, setComposing] = useState(false)
  const composingRef = useRef(false)
  const request = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => () => request.current?.abort(), [])

  const run = async (phase: 'search' | 'locate', action: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(phase)
    setError('')
    try {
      await action(controller.signal)
    } catch (cause: unknown) {
      if (!controller.signal.aborted) setError(failureReason(cause))
    } finally {
      if (request.current === controller && !controller.signal.aborted) {
        request.current = null
        setBusy(null)
      }
    }
  }

  const search = (keyword: string): void => {
    if (!keyword || composingRef.current || request.current) return
    setResults(null)
    void run('search', async signal => {
      const page = await fetchCatalog({ ...filters, missingCovers, q: query, locate: keyword, offset: 0, limit: 60 }, signal)
      if (signal.aborted) return
      if (!page.planningReady && (filters.maxEps > 0 || filters.finished)) throw new Error('篇幅与播出状态筛选暂不可用')
      setResults(sortAnimeSearchHits(page.items))
    })
  }

  useAnimeSearchDebounce(value, !composing, search)

  const changeQuery = (next: string): void => {
    request.current?.abort()
    request.current = null
    setBusy(next.trim() && !composingRef.current ? 'search' : null)
    setError('')
    setResults(null)
    setValue(next)
  }

  let status = error
  if (busy) status = busy === 'locate' ? '正在定位…' : '正在查找…'
  else if (!error && results?.length === 0) status = '当前列表中没有匹配的番剧'

  return <CatalogDialog title="定位番剧" className="catalog-locate-dialog" trigger={trigger} initialFocus={input} onClose={onClose}>
    <div className="searchbar catalog-locate-search">
      <Ic name="search" />
      <input ref={input} value={value} maxLength={80} autoComplete="off" spellCheck={false}
        onChange={event => changeQuery(event.target.value)}
        onCompositionStart={event => {
          composingRef.current = true
          setComposing(true)
          changeQuery(event.currentTarget.value)
        }}
        onCompositionEnd={event => {
          composingRef.current = false
          setComposing(false)
          changeQuery(event.currentTarget.value)
        }}
        placeholder="搜中文名、作品原名或别名" aria-label="要定位的番名" />
    </div>
    <div className="catalog-locate-status small">
      {busy && <Spinner size={16} />}
      <span role={error ? 'alert' : 'status'}>{status}</span>
      {error && !results && <button type="button" className="link" onClick={() => search(value.trim())}>重新搜索</button>}
    </div>
    <div className="catalog-locate-results" aria-busy={busy === 'search'}>
      {results?.map(item => <AnimeSearchResultRow key={item.bgmId} hit={item} className="add-hit catalog-locate-result" fullDate>
        <button type="button" className="btn btn-sm btn-primary catalog-locate-action" disabled={!!busy}
          aria-label={`定位${item.nameCn || item.name}${item.date ? `，${item.date}` : ''}`}
          onClick={() => void run('locate', signal => onLocate(item.bgmId, signal))}>定位</button>
      </AnimeSearchResultRow>)}
    </div>
  </CatalogDialog>
}
