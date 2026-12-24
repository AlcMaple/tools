import { AnimeOrderBar, orderLabel } from './AnimeOrderBar'
import { isAnimeOrder, type AnimeOrder } from '../shared/anime-order'
import { CatalogCover } from './CatalogCover'
// 全部番剧 —— 离线索引里的整张动画表，皮肤沿用周历的拍立得海报墙（纵向排布）。
// 封面由服务端后台慢慢补，没补到的就是纸片占位；打开预览时才按需读取原图。
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { isCatalogBookmark, type CatalogBookmark, type CatalogFilters } from '../shared/catalog-position'
import type { CatalogItem, CalendarItem, Track } from './api'
import { fetchCatalog, sourceById, SOURCES } from './api'
import { Poster, type PosterWatch } from './CalendarPage'
import { CatalogEditDialog } from './CatalogEditDialog'
import { CatalogDetailsDialog } from './CatalogDetailsDialog'
import { CatalogLocateDialog } from './CatalogLocateDialog'
import { requestAnimeWatch } from './findAnimeEvents'
import { Select } from './Select'
import { Ic, Spinner } from './SketchIcon'
import { useSourceWatch } from './tracks/useSourceWatch'
import { useTrackToggle } from './useTrackToggle'
import { CatalogDiscovery, GenreManager, type DiscoveryFilters } from './CatalogDiscovery'
import { auth, useAuth } from './auth'
import { RelatedAnimeDialog } from './RelatedAnimeDialog'
import { CatalogGrid, type CatalogJump } from './CatalogGrid'
import { CatalogItems } from './catalogItems'
import { WatchSourceDialog } from './tracks/WatchActions'
import { watchEp } from './tracks/common'
import { RequestTransportError } from './request'
import { toast } from './Toast'
import { CATALOG_EPISODES_EVENT } from './externalWatch'

const PAGE = 48
const NEXT_PAGE = 96

const DEFAULT_FILTERS: CatalogFilters = { year: 0, sort: 'score', include: [], exclude: [], maxEps: 0, finished: false }
// 手动选择与搜索仍在本次打开网站时沿用，从书签带回的条件不变成下次进页的默认值
const lastFilters = new Map<number, CatalogFilters>()
const lastQueries = new Map<number, string>()
const viewerKey = (owner: number, restricted: boolean, admin: boolean) => owner + ':' + Number(restricted) + ':' + Number(admin) + ':'
const filterKey = (owner: number, restricted: boolean, admin: boolean, missingCovers: boolean, q: string, filters: CatalogFilters): string =>
  viewerKey(owner, restricted, admin) + JSON.stringify([missingCovers, q, filters.year, filters.sort, filters.include, filters.exclude, filters.maxEps, filters.finished])

function readBookmark(key: string): CatalogBookmark | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    return isCatalogBookmark(raw) ? raw : null
  } catch { return null }
}

// 切回看过的条件先显示首批再刷新，其他筛选不累积整份浏览历史；
// 键里带账号，退出登录后不会把只给登录用户看的条目摆给访客
interface CachedView { items: CatalogItem[]; total: number; admin: boolean; genres: string[]; planningReady: boolean }
const viewCache = new Map<string, CachedView>()
const VIEW_CACHE_MAX = 12
interface CatalogWindow { key: string; start: number; end: number; items: CatalogItems; jump?: CatalogJump; revision: number }
const EMPTY_WINDOW: CatalogWindow = { key: '', start: 0, end: 0, items: CatalogItems.from([]), revision: 0 }
type PageDirection = 'before' | 'after'
type Load = { kind: 'first'; returnToTop?: true } | { kind: PageDirection } | { kind: 'resume'; bookmark: CatalogBookmark }
type PageFailures = { key: string; first?: string; before?: string; after?: string }

const thisYear = new Date().getFullYear()
const YEAR_OPTIONS = [
  { id: '0', text: '全部年份' },
  ...Array.from({ length: thisYear - 1960 + 2 }, (_, i) => String(thisYear + 1 - i)).map((y) => ({ id: y, text: `${y} 年` })),
]

function asCalendarItem(item: CatalogItem): CalendarItem {
  return { id: item.bgmId, downloadBlocked: item.downloadBlocked, name: item.name, name_cn: item.nameCn, url: '', cover: item.cover, airDate: item.date, episodes: item.eps, score: item.score }
}

function metaOf(item: CatalogItem, sort: AnimeOrder): string[] {
  const year = /^[1-9]\d{3}/.exec(item.date)?.[0]
  return [orderLabel(sort, item.date, item.score, item.votes),
    sort.startsWith('score') && year ? year + '年' : '',
    item.eps > 0 ? item.eps + '集' : '', item.shared ? '用户补充' : ''].filter(Boolean)
}

function initialFilters(owner: number): CatalogFilters {
  const saved = lastFilters.get(owner)
  if (saved) return saved
  try {
    const sort = localStorage.getItem('catalog.sort:' + owner)
    if (isAnimeOrder(sort)) return { ...DEFAULT_FILTERS, sort }
  } catch { /* 无痕模式沿用本次会话 */ }
  return DEFAULT_FILTERS
}

function catalogFailureReason(error: unknown): string {
  if (error instanceof RequestTransportError) {
    if (error.kind === 'offline') return '当前网络已断开'
    if (error.kind === 'timeout') return '等待目录响应超时'
    return '暂时连不上目录服务'
  }
  if (error instanceof TypeError) return navigator.onLine === false ? '当前网络已断开' : '读取目录时连接中断'
  return error instanceof Error ? error.message : '没有收到目录结果'
}

function CatalogPagination({ direction, busy, disabled, failure, onLoad }: {
  direction: PageDirection; busy: boolean; disabled: boolean; failure?: string; onLoad: () => void
}): JSX.Element {
  const before = direction === 'before'
  const label = before ? '加载前面的番剧' : '加载更多'
  if (busy) return <div className="catalog-pagination-content muted small" role="status"><Spinner size={20} />{before ? '正在加载前面的番剧…' : '正在加载更多番剧…'}</div>
  return <div className="catalog-pagination-content">
    {failure && <span className="small" role="alert">{before ? '前面的番剧加载失败' : '加载更多失败'} · {failure}</span>}
    <button type="button" className="btn btn-ghost" disabled={disabled} onClick={onLoad}>
      {failure ? `重试${label}` : label}
    </button>
  </div>
}

function CatalogCoverPreview({ item, trigger, onClose, scope }: { scope: string; item: CatalogItem; trigger: HTMLButtonElement; onClose: () => void }): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  // 以当前封面的比例固定预览框，原图的像素尺寸不会重新撑大弹窗
  const [aspect] = useState(() => {
    const image = trigger.querySelector('img')
    return image?.naturalWidth && image.naturalHeight ? image.naturalWidth / image.naturalHeight : 3 / 4
  })
  const title = item.nameCn || item.name

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => {
      element.close()
      if (trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [trigger])

  return createPortal(
    <dialog ref={dialog} className="catalog-cover-preview" aria-label={`${title}的封面`}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => {
        if (event.target !== event.currentTarget) return
        const rect = event.currentTarget.getBoundingClientRect()
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose()
      }}>
      <div className="catalog-cover-frame" style={{ aspectRatio: aspect, width: `min(900px, calc(100vw - 52px), calc(${aspect * 100}svh - ${aspect * 52}px))` }}>
        <CatalogCover scope={scope} raw={item.cover} id={item.bgmId} role="preview" title={title + ' 封面'} />
      </div>
      <button type="button" className="catalog-cover-close" onClick={onClose} aria-label="关闭封面预览" autoFocus><Ic name="x" cls="ic" /></button>
    </dialog>, document.body,
  )
}

export function CatalogPage({ prepareBackToTop }: { prepareBackToTop: Ref<() => void> }): JSX.Element {
  useEffect(() => {
    if (document.hidden || new URLSearchParams(location.search).get('catalogPerf') !== '1') return
    let cancelled = false, stop: (() => void) | undefined
    void import('./catalogPerformance').then(({ startCatalogPerformance }) => {
      if (!cancelled && !document.hidden) stop = startCatalogPerformance()
    }).catch(error => reportError(error))
    return () => { cancelled = true; stop?.() }
  }, [])
  const { user, ready: authReady, error: authError } = useAuth()
  const owner = user?.id ?? 0
  const restricted = user?.restrictedCatalog === true
  const adminRole = user?.admin === true
  const coverScope = viewerKey(owner, restricted, adminRole)
  const [missingCovers, setMissingCovers] = useState(false)
  const bookmarkKey = authReady && !authError ? `mapletools-catalog-position-v1:${user?.id ?? 'guest'}` : null
  const [offer, setOffer] = useState<{ key: string; bookmark: CatalogBookmark | null } | null>(null)
  const bookmark = bookmarkKey && offer?.key === bookmarkKey ? offer.bookmark : null
  const [resumeNote, setResumeNote] = useState('')
  const [query, setQuery] = useState(() => lastQueries.get(owner) ?? '')
  const [q, setQ] = useState(() => query.trim())
  const [filters, setFilters] = useState(() => initialFilters(owner))
  const [resetTags, setResetTags] = useState(0)
  const [managing, setManaging] = useState(false)
  const currentFilters = useRef(filters)
  const { year, sort, include, exclude, maxEps, finished } = filters
  const discovery: DiscoveryFilters = useMemo(() => ({ include, exclude }), [include, exclude])
  const updateFilters = (change: Partial<CatalogFilters>): void => {
    const next = { ...currentFilters.current, ...change }
    currentFilters.current = next
    lastFilters.set(owner, next)
    if (change.sort) {
      try { localStorage.setItem('catalog.sort:' + owner, next.sort) } catch { /* 保留内存偏好 */ }
    }
    setFilters(next)
  }
  const [planningReady, setPlanningReady] = useState(false)
  const [genres, setGenres] = useState<string[]>([])
  const viewKey = filterKey(owner, restricted, adminRole, missingCovers, q, filters)
  const [locator, setLocator] = useState<{ key: string; trigger: HTMLButtonElement } | null>(null)
  useEffect(() => { setLocator(current => current?.key === viewKey ? current : null) }, [viewKey])
  const [admin, setAdmin] = useState(false)
  const [details, setDetails] = useState<{ id: number; owner: number } | null>(null)
  const [coverPreview, setCoverPreview] = useState<{ item: CatalogItem; scope: string; trigger: HTMLButtonElement } | null>(null)
  useEffect(() => { setDetails(null); setCoverPreview(null) }, [user?.id])
  const [editing, setEditing] = useState<CatalogItem | null>(null)
  const [relatedId, setRelatedId] = useState<number | null>(null)
  const [watchChoice, setWatchChoice] = useState<Track | null>(null)
  const [range, setRange] = useState(EMPTY_WINDOW)
  const [gridRevision, setGridRevision] = useState(0)
  useEffect(() => range.items.compact(), [range.items])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState<Load['kind'] | null>('first')
  const [failures, setFailures] = useState<PageFailures>({ key: '' })
  const stale = range.key !== viewKey
  const currentFailures: Partial<PageFailures> = failures.key === viewKey ? failures : {}
  const items = stale && (!range.key.startsWith(coverScope) || missingCovers || currentFailures.first) ? EMPTY_WINDOW.items : range.items
  const controller = useRef<AbortController | null>(null)
  const resumedView = useRef<string | null>(null)
  const beforeRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)

  const track = useTrackToggle()
  const sourceWatch = useSourceWatch(message => toast(`片源操作失败，${message}`, { err: true }))
  const watchTarget = watchChoice && (track.tracksById.get(watchChoice.bgmId) ?? watchChoice)
  const posterWatch: PosterWatch = {
    tracksById: track.tracksById,
    bindings: sourceWatch.bindings,
    locating: sourceWatch.locating,
    onOpenSource: setWatchChoice,
    onContinue: (t, source, mode, rebind) => sourceWatch.continueWatch(sourceById(source), t, mode, rebind),
  }

  useEffect(() => {
    if (!bookmarkKey) return
    const refresh = (): void => setOffer({ key: bookmarkKey, bookmark: readBookmark(bookmarkKey) })
    const onStorage = (event: StorageEvent): void => {
      if (event.key === bookmarkKey || event.key === null) refresh()
    }
    refresh()
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [bookmarkKey])

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(query.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [query])

  const load = (request: Load): void => {
    const { kind } = request
    const resume = request.kind === 'resume' ? request.bookmark : null
    const returnToTop = request.kind === 'first' && request.returnToTop
    const adjacent = kind === 'before' || kind === 'after'
    if (adjacent && (controller.current || range.key !== viewKey)) return
    const offset = kind === 'before' ? Math.max(0, range.start - PAGE) : kind === 'after' ? range.end : 0
    const limit = kind === 'before' ? range.start - offset : kind === 'after' ? Math.min(NEXT_PAGE, total - offset) : PAGE
    if (limit <= 0) return
    controller.current?.abort()
    const key = viewKey
    if (kind === 'first') setFailures({ key })
    if (adjacent) setFailures(previous => ({ ...(previous.key === key ? previous : {}), key, [kind]: undefined }))
    if (!adjacent) setResumeNote('')
    if (kind === 'first') {
      const cached = authReady && !authError && !missingCovers ? viewCache.get(key) : undefined
      const useCached = cached && (!returnToTop || cached.total === total && cached.admin === admin && cached.planningReady === planningReady)
      if (useCached) {
        setPlanningReady(cached.planningReady)
        setAdmin(cached.admin)
        setGenres(cached.genres)
        setTotal(cached.total)
        const items = CatalogItems.from(cached.items)
        setRange(prev => ({ ...EMPTY_WINDOW, key, end: items.length, items, revision: prev.revision }))
        if (returnToTop) {
          controller.current = null
          setLoading(null)
          return
        }
      } else if (returnToTop) {
        setRange(prev => ({ ...EMPTY_WINDOW, revision: prev.revision }))
      }
    }
    const ctl = new AbortController()
    controller.current = ctl
    setLoading(kind)
    fetchCatalog({ ...(resume?.filters ?? filters), q: resume ? '' : q, offset, limit, around: resume?.ids, missingCovers }, ctl.signal)
      .then((r) => {
        if (ctl.signal.aborted || controller.current !== ctl) return
        if (r.restrictedCatalog !== undefined && (r.restrictedCatalog !== restricted || r.admin !== adminRole)) {
          setRange(EMPTY_WINDOW)
          setAdmin(false)
          viewCache.clear()
          if (authReady) void auth.init(false)
          return
        }
        if (kind === 'resume') {
          const resume = request.bookmark
          if (r.position === undefined || (!r.planningReady && (resume.filters.maxEps > 0 || resume.filters.finished))) {
            setResumeNote('暂时接不上上次的位置，稍后再试')
            return
          }
          if (!r.position) {
            setResumeNote('找不到上次浏览的位置')
            return
          }
          const { id, offset: start } = r.position
          const nextKey = filterKey(owner, restricted, adminRole, false, '', resume.filters)
          setFailures({ key: nextKey })
          if (nextKey !== key) resumedView.current = nextKey
          updateFilters(resume.filters)
          lastQueries.delete(owner)
          setQuery('')
          setQ('')
          const items = CatalogItems.from(r.items)
          setRange(prev => ({ key: nextKey, start, end: start + items.length, items, jump: { id }, revision: prev.revision + 1 }))
        } else if (kind === 'first') {
          if (authReady && !authError && !missingCovers) {
            viewCache.delete(key)
            viewCache.set(key, { items: r.items.slice(0, PAGE), total: r.total, admin: r.admin, genres: r.genres, planningReady: !!r.planningReady })
            if (viewCache.size > VIEW_CACHE_MAX) viewCache.delete(viewCache.keys().next().value as string)
          }
          const items = CatalogItems.from(r.items)
          setRange(prev => ({ ...EMPTY_WINDOW, key, end: items.length, items, revision: prev.revision }))
        } else {
          if (kind === 'before' && r.items.length === 0) throw new Error('没有收到前面的番剧')
          setRange(prev => {
            const items = prev.items.extend(r.items, kind)
            return kind === 'before'
              ? { ...prev, start: offset, items }
              : { ...prev, end: offset + r.items.length, items }
          })
        }
        setPlanningReady(!!r.planningReady)
        if (!resume && !r.planningReady && (maxEps > 0 || finished)) updateFilters({ maxEps: 0, finished: false })
        setAdmin(r.admin)
        setGenres(r.genres)
        setTotal(r.total)
      })
      .catch((error: unknown) => {
        if (ctl.signal.aborted || controller.current !== ctl) return
        const reason = catalogFailureReason(error)
        if (kind === 'resume') setResumeNote(reason)
        else setFailures(previous => ({ ...(previous.key === key ? previous : {}), key, [kind]: reason }))
      })
      .finally(() => {
        if (controller.current !== ctl) return
        controller.current = null
        setLoading(null)
      })
  }

  useImperativeHandle(prepareBackToTop, () => () => {
    if (!stale && range.start > 0) {
      // 先撤下旧窗口和它的滚动锚点，回到页首就不会再被前插补位拉回卡片
      flushSync(() => {
        setGridRevision(revision => revision + 1)
        load({ kind: 'first', returnToTop: true })
      })
    } else if (loading === 'resume') {
      controller.current?.abort()
      controller.current = null
      setLoading(null)
    }
  })

  useEffect(() => {
    if (resumedView.current === viewKey) resumedView.current = null
    else load({ kind: 'first' })
  }, [viewKey])
  useEffect(() => () => controller.current?.abort(), [])

  useEffect(() => {
    const update = (event: Event): void => {
      const { id, eps } = (event as CustomEvent<{ id: number; eps: number }>).detail
      const index = range.items.indexOf(id)
      if (index < 0) return
      const [item] = range.items.slice(index, index + 1)
      if (item.eps === eps) return
      viewCache.clear()
      setEditing(prev => prev?.bgmId === id ? { ...prev, eps } : prev)
      if (maxEps && (eps <= 0 || eps > maxEps)) load({ kind: 'first' })
      else setRange(prev => {
        const at = prev.items.indexOf(id)
        if (at < 0) return prev
        const [current] = prev.items.slice(at, at + 1)
        return { ...prev, items: prev.items.replace(at, { ...current, eps }) }
      })
    }
    window.addEventListener(CATALOG_EPISODES_EVENT, update)
    return () => window.removeEventListener(CATALOG_EPISODES_EVENT, update)
  }, [range, viewKey])

  const hasBefore = !stale && range.start > 0
  const hasMore = !stale && range.end < total
  const autoBefore = hasBefore && !currentFailures.before && !currentFailures.first
  const autoAfter = hasMore && !currentFailures.after && !currentFailures.first
  useEffect(() => {
    const before = beforeRef.current, after = moreRef.current
    if ((!autoBefore && !autoAfter) || loading || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (autoBefore && entries.some(e => e.target === before && e.isIntersecting)) load({ kind: 'before' })
      else if (autoAfter && entries.some(e => e.target === after && e.isIntersecting)) load({ kind: 'after' })
    }, { rootMargin: `600px 0px ${Math.round(window.innerHeight * 2.5)}px 0px` })
    if (autoBefore && before) observer.observe(before)
    if (autoAfter && after) observer.observe(after)
    return () => {
      observer.disconnect()
      observer.takeRecords()
    }
  }, [viewKey, autoBefore, autoAfter, loading, range.start, range.end, total])

  const remember = (ids: number[]): void => {
    if (!bookmarkKey) return
    try { localStorage.setItem(bookmarkKey, JSON.stringify({ filters, ids } satisfies CatalogBookmark)) } catch {}
  }
  const resume = (): void => {
    if (!bookmarkKey || loading === 'resume') return
    const latest = readBookmark(bookmarkKey)
    if (latest) load({ kind: 'resume', bookmark: latest })
    else setOffer(null)
  }
  const changeQuery = (next: string): void => {
    if (loading === 'resume') {
      controller.current?.abort()
      controller.current = null
      setLoading(null)
    }
    if (next) lastQueries.set(owner, next)
    else lastQueries.delete(owner)
    setQuery(next)
  }

  const openLocator = (trigger: HTMLButtonElement): void => {
    const appliedQuery = query.trim()
    setQ(appliedQuery)
    setLocator({ key: filterKey(owner, restricted, adminRole, missingCovers, appliedQuery, filters), trigger })
  }

  const locate = async (id: number, signal: AbortSignal): Promise<void> => {
    const loaded = !stale && !currentFailures.first && items.indexOf(id) >= 0
    const page = loaded ? null : await fetchCatalog({ ...filters, q, offset: 0, limit: PAGE, around: [id], missingCovers }, signal)
    if (signal.aborted) return
    const jump: CatalogJump = { id, locate: true }
    if (page) {
      if (!page.planningReady && (maxEps > 0 || finished)) throw new Error('篇幅与播出状态筛选暂不可用')
      const position = page.position
      if (!position || position.id !== id || !page.items.some(item => item.bgmId === id)) throw new Error('这部番已不在当前列表中')
      const start = position.offset
      const items = CatalogItems.from(page.items)
      setRange(prev => ({ ...prev, key: viewKey, start, end: start + items.length, items, jump }))
      setFailures({ key: viewKey })
      setPlanningReady(!!page.planningReady)
      setGenres(page.genres)
      setAdmin(page.admin)
      setTotal(page.total)
    } else {
      setRange(prev => ({ ...prev, jump }))
    }
    controller.current?.abort()
    controller.current = null
    setLoading(null)
    setLocator(null)
  }

  // 页头的扇面跟着当前列表走：筛了年份 / 搜了名字，叠着的就是那几部
  const fan = useMemo(() => items.firstCovers(), [items])

  const summary = useMemo(() => {
    if (stale) return ''
    if (q) return `搜到 ${total} 部`
    return `${year > 0 ? `${year} 年 · ` : ''}共 ${total.toLocaleString()} 部`
  }, [stale, q, year, total])

  const applied: [string, () => void][] = []
  for (const field of ['include', 'exclude'] as const) {
    for (const tag of filters[field]) {
      applied.push([(field === 'exclude' ? '排除' : '') + tag, () => {
        updateFilters({ [field]: filters[field].filter(t => t !== tag) })
      }])
    }
  }
  if (year) applied.push([year + ' 年', () => updateFilters({ year: 0 })])
  if (maxEps) applied.push([maxEps + '集以内', () => updateFilters({ maxEps: 0 })])
  if (missingCovers) applied.push(['只看无封面', () => setMissingCovers(false)])
  const clearFilters = (): void => {
    setResetTags(n => n + 1)
    setMissingCovers(false)
    updateFilters({ year: 0, include: [], exclude: [], finished: false, maxEps: 0 })
  }

  return (
    <div className={`catalog-page${fan.length ? '' : ' no-art'}`}>
      {locator?.key === viewKey && <CatalogLocateDialog filters={filters} missingCovers={missingCovers} query={q} trigger={locator.trigger}
        onLocate={locate} onClose={() => setLocator(null)} failureReason={catalogFailureReason} />}
      {coverPreview && coverPreview.scope === coverScope && <CatalogCoverPreview scope={coverScope} item={coverPreview.item} trigger={coverPreview.trigger} onClose={() => setCoverPreview(null)} />}
      {details && details.owner === (user?.id ?? 0) && <CatalogDetailsDialog
        key={`${details.owner}:${details.id}`} id={details.id} onClose={() => setDetails(null)}
        canTrack={track.canTrack} tracked={track.tracked.has(details.id)} trackError={track.error ? `追番 · ${track.error}` : null}
        onTrack={item => track.toggle(asCalendarItem(item), 0, 'plan')}
        onWatch={item => { const own = track.tracksById.get(item.bgmId); setDetails(null); requestAnimeWatch(asCalendarItem(item), own ? watchEp(own) : undefined) }}
        onSharedSaved={() => { viewCache.clear(); load({ kind: 'first' }) }}
      />}
      <header className="sketch-hero">
        <div className="sketch-hero-body">
          <div className="catalog-heading">
            <div>
              <h1 className="title-sketch" style={{ fontSize: 34 }}>全部番剧</h1>
              <p className="muted small mt8">{summary || '\u00a0'}</p>
            </div>
            {bookmark && !missingCovers && <div className="catalog-resume">
              <button type="button" className="btn" disabled={loading === 'resume'} aria-busy={loading === 'resume'} onClick={resume}>继续上次浏览</button>
              <span className="catalog-resume-note" role="status">{resumeNote}</span>
            </div>}
          </div>
          <div className="row catalog-toolbar">
            <div className="catalog-title-search">
              <div className="searchbar searchbar-clearable">
                <Ic name="search" cls="ic" />
                <input
                  spellCheck={false}
                  autoComplete="off"
                  value={query}
                  onChange={(e) => changeQuery(e.target.value)}
                  placeholder="搜番名、日文名或别名…"
                  aria-label="搜索全部番剧"
                />
                {query && <button type="button" className="search-clear" onClick={() => changeQuery('')} aria-label="清空搜索"><Ic name="x" cls="ic ic-sm" /></button>}
              </div>
              <button type="button" className="btn catalog-locate-trigger" aria-label="定位番剧" aria-haspopup="dialog" onClick={event => openLocator(event.currentTarget)}>定位</button>
            </div>
            <div className="catalog-year">
              <Select options={YEAR_OPTIONS} value={String(year)} onChange={(id) => updateFilters({ year: Number(id) })} placeholder="全部年份" />
            </div>
            {planningReady && <>
              <div className="catalog-length">
                <Select options={[{ id: '0', text: '不限集数' }, { id: '13', text: '13 集以内' }, { id: '26', text: '26 集以内' }, { id: '52', text: '52 集以内' }]} value={String(maxEps)} onChange={id => updateFilters({ maxEps: Number(id) })} placeholder="不限集数" />
              </div>
              {planningReady && <button type="button" className={`catalog-finished${finished ? ' on' : ''}`} aria-pressed={finished} onClick={() => updateFilters({ finished: !finished })}>已播完</button>}
            </>}
            <div className="catalog-order-row">
              <AnimeOrderBar value={sort} onChange={sort => updateFilters({ sort })} />
              {admin && <div className="catalog-admin">
                <button type="button" aria-pressed={missingCovers} onClick={() => setMissingCovers(value => !value)}>只看无封面</button>
                <button type="button" aria-expanded={managing} onClick={() => setManaging(on => !on)}>{managing ? '收起管理' : '管理题材'}</button>
              </div>}
            </div>
          </div>
        </div>
        {fan.length > 0 && (
          <div className="catalog-fan" aria-hidden="true">
            {fan.map((item) => <CatalogCover key={item.bgmId} scope={coverScope} raw={item.cover} id={item.bgmId} role="fan" />)}
          </div>
        )}
      </header>

      <CatalogDiscovery key={range.revision + ':' + resetTags} value={discovery} genres={genres} onApply={updateFilters} />
      {admin && managing && <GenreManager onSaved={() => { viewCache.clear(); load({ kind: 'first' }) }} />}
      {applied.length > 0 && <div className="catalog-applied">
        {applied.map(([label, remove], i) => <button type="button" key={i + label} aria-label={'移除' + label} onClick={remove}>{label}<Ic name="x" cls="ic ic-sm" /></button>)}
        <button type="button" className="link" aria-label="清空筛选" onClick={clearFilters}>清空筛选</button>
      </div>}
      {sourceWatch.modals}
      {watchTarget && <WatchSourceDialog
        ep={watchEp(watchTarget)}
        bound={Object.fromEntries(SOURCES.map(source => [source.id, sourceWatch.bindings[source.id][watchTarget.bgmId]]))}
        onClose={() => setWatchChoice(null)}
        onPick={(source, mode, rebind) => posterWatch.onContinue(watchTarget, source, mode, rebind)}
      />}
      {relatedId !== null && <RelatedAnimeDialog key={relatedId} id={relatedId} tracks={track.tracksById}
        onAdd={item => { if (!track.tracked.has(item.bgmId)) track.toggle(asCalendarItem(item), 0, 'plan') }} onClose={() => setRelatedId(null)} />}
      {editing && (
        <CatalogEditDialog
          key={owner}
          userId={owner}
          scope={coverScope}
          item={editing}
          onSaved={(next) => {
            // 只有手改过的标签是完整列表（索引标签回给前端时截了前 6 个），据此判断；改了标签可能不再符合题材条件：原地拿掉这一张，不重读目录，免得丢滚动位置
            const stillMatches = (!missingCovers || !next.cover)
              && (!next.edited?.tags || discovery.include.every((t) => next.tags.includes(t)) && !discovery.exclude.some((t) => next.tags.includes(t)))
            setRange(prev => {
              const at = prev.items.indexOf(next.bgmId)
              if (at < 0) return prev
              return { ...prev, end: prev.end - (stillMatches ? 0 : 1), items: prev.items.replace(at, stillMatches ? next : null) }
            })
            if (!stillMatches && items.indexOf(next.bgmId) >= 0) setTotal(n => Math.max(0, n - 1))
            viewCache.clear()
            setEditing(next)
          }}
          onClose={() => setEditing(null)}
        />
      )}

      {currentFailures.first && items.length > 0 && <div className="catalog-refresh-note">
        <div className="catalog-pagination-content">
          <span className="small" role="alert">目录刷新失败 · {currentFailures.first}</span>
          <button type="button" className="btn btn-ghost" onClick={() => load({ kind: 'first' })}>重试加载目录</button>
        </div>
      </div>}

      {hasBefore && <div ref={beforeRef} className="catalog-before catalog-pagination">
        <CatalogPagination direction="before" busy={loading === 'before'} disabled={loading !== null} failure={currentFailures.before} onLoad={() => load({ kind: 'before' })} />
      </div>}

      {items.length === 0 && loading ? (
        <div className="page-state" role="status"><Spinner size={36} /><p className="faint small">正在加载番剧目录…</p></div>
      ) : items.length === 0 && currentFailures.first ? (
        <div className="page-state catalog-initial-error">
          <p className="small" role="alert">目录加载失败 · {currentFailures.first}</p>
          <button type="button" className="btn" onClick={() => load({ kind: 'first' })}>重试加载目录</button>
        </div>
      ) : items.length === 0 ? (
        <div className="page-state"><p className="faint small">{missingCovers ? '没有符合当前条件的无封面番剧' : maxEps > 0 || finished ? '没有符合这些条件的番，试着放宽集数或取消已播完' : discovery.include.length || discovery.exclude.length ? '没有符合这些条件的番，试着减少题材或清空题材筛选' : q ? (year > 0 ? `没有找到 ${year} 年的「${q}」` : `没有找到「${q}」，换个名字试试`) : '这一年没有收录的番'}</p>
          {applied.length || finished ? <button className="btn" type="button" onClick={clearFilters}>放宽筛选</button>
            : q && <button className="btn" type="button" onClick={() => changeQuery('')}>清空搜索</button>}
        </div>
      ) : (
        <CatalogGrid key={`${range.key}:${range.revision}:${gridRevision}`} items={items} stale={stale} jump={range.jump}
          atStart={range.start === 0} onBrowse={bookmarkKey && !missingCovers && !stale && !query.trim() && !q && loading !== 'resume' ? remember : undefined}
          render={(item, deferCover) => (
          <Poster
            key={item.bgmId}
            item={asCalendarItem(item)}
            coverScope={coverScope}
            deferCover={deferCover}
            weekday={0}
            canTrack={track.canTrack}
            tracked={track.tracked.has(item.bgmId)}
            onToggle={(i, w) => track.toggle(i, w, 'plan')}
            watch={item.shared ? undefined : posterWatch}
            meta={metaOf(item, sort)}
            onCoverPreview={trigger => setCoverPreview({ item, scope: coverScope, trigger })}
            onDetails={() => setDetails({ id: item.bgmId, owner: user?.id ?? 0 })}
            located={!stale && range.jump?.locate && range.jump.id === item.bgmId}
            details={item.tags.length > 0 ? <div className="catalog-tags">{[...new Set(item.tags)].map(tag => <span key={tag}>{tag}</span>)}</div> : undefined}
            onRelated={item.shared ? undefined : () => setRelatedId(item.bgmId)}
            coverExtra={admin && !item.shared && (
              <button type="button" className="catalog-edit-btn" onClick={() => setEditing(item)} aria-label="编辑卡片" title="编辑卡片">
                <Ic name="pencil" cls="ic ic-sm" />
              </button>
            )}
          />
        )} />
      )}

      {hasMore && (
        <div ref={moreRef} className="trk-more catalog-pagination">
          <CatalogPagination direction="after" busy={loading === 'after'} disabled={loading !== null} failure={currentFailures.after} onLoad={() => load({ kind: 'after' })} />
        </div>
      )}
    </div>
  )
}
