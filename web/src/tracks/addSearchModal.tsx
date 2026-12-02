import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { coverImageProps, reportSlowSearch, searchAnime, searchAnimeOnline, type AnimeHit, type AnimeSearchMode } from '../api'
import { isSharedAnimeId } from '../../shared/shared-anime'
import type { AuthUser } from '../auth'
import { Ic, Spinner } from '../SketchIcon'
import { runSearchTrackAdd, watchSearchTrackAdds, type SearchTrackAddStatus } from '../tracksSync'

// ── 加番搜索弹窗 ───────────────────────────────────────────────────────────────
// 默认搜索由服务端翻离线索引 → 已加番共享补充；点「在线搜 Bangumi」才访问在线结果。
// 防抖 300ms；点击后弹窗不关，逐部等回执，已存在的条目不可重复加。
// 「自己记一条」用负数 bgmId 留下待回填的手动条目；从卡片进入时复用这扇窗选 BGM 并回填。
// 索引超过这个天数没更新就提示。一周一档 + 3 天容错：正常同步永远碰不到，挂了才会露头
const STALE_AFTER_DAYS = 10
const SLOW_SEARCH_MS = 3000

const ADD_COPY = {
  subtitle: '按番名搜索，也可以先记一条手帐',
  backfillSubtitle: '可关联 Bangumi 或站内公开条目，进度、标签和个人封面会留在手帐里',
  searchPlaceholder: '搜中文名、作品原名或别名',
  loadingLocal: '纱雾正在翻目录……',
  loadingOnline: '纱雾去 Bangumi 门口问问……',
  idle: '把番名写进来，纱雾帮你翻目录……',
  noIndex: '番剧目录还没整理好……晚点再来，别催。',
  stale: (days: number) => `索引已经 ${days} 天没更新……纱雾先照现有的找，新番可能还没翻到。`,
  noResults: (query: string) => `没有找到「${query}」……换个名字再试试？`,
  online: 'Bangumi 在线搜索已完成',
  onlineNoResults: (query: string) => `Bangumi 也没找到「${query}」……换个名字再试试？`,
  onlineAction: '在线搜',
  localAction: '离线搜',
  network: 'Bangumi 的回信没接上，纱雾先放一边……',
  searchTab: '搜索条目',
  customTab: '自己记一条',
  customTitle: '先记下番名',
  customSubtitle: '稍后可以关联已有条目，或补充公开资料',
  customPlaceholder: '番名写在这里……',
  customSubmit: '贴进手帐',
  customEmpty: '先写个标题嘛……',
  backfillAction: '回填',
  backfillBusy: '回填中…',
  tracked: '已加入',
  add: '加入',
  adding: '加入中…',
  checkingAdd: '确认中…',
  findTitle: '找番',
  findSubtitle: '想看哪部，搜到就能直接看，也能先追上',
  want: '追番',
} as const

type AddTab = 'search' | 'custom'

function resultYear(hit: AnimeHit): number | null {
  const year = /^\d{4}/.exec(hit.date)?.[0]
  return year && Number(year) > 0 ? Number(year) : null
}

export interface BackfillTarget {
  customBgmId: number
  title: string
}

export function AddSearchModal({
  account,
  trackedIds,
  onAddCustom,
  backfill,
  onBackfill,
  onPublish,
  initialQuery,
  renderTry,
  onClose,
}: {
  account: Pick<AuthUser, 'id' | 'username'>
  trackedIds: Set<number>
  onAddCustom: (title: string) => Promise<void>
  backfill?: BackfillTarget
  onBackfill?: (customBgmId: number, hit: AnimeHit) => Promise<void>
  onPublish?: () => void
  initialQuery?: string
  // 传了就是全局「找番」：结果行多一个「试看」，不提供自记条目
  renderTry?: (hit: AnimeHit) => JSX.Element
  onClose: () => void
}): JSX.Element {
  const finding = !!renderTry && !backfill
  const [query, setQuery] = useState(initialQuery ?? '')
  const [composing, setComposing] = useState(false)
  const composingRef = useRef(false)
  const inputAt = useRef(performance.now())
  const [completedSearch, setCompletedSearch] = useState<{
    id: number; q: string; mode: AnimeSearchMode; started: number; startedAt: number;
    inputWaitMs: number; readyMs: number; sortMs: number; count: number
  } | null>(null)
  const [results, setResults] = useState<AnimeHit[]>([])
  const [ready, setReady] = useState(true)
  const [loading, setLoading] = useState(false)
  const [mode, setMode] = useState<AnimeSearchMode>('local')
  const [tab, setTab] = useState<AddTab>('search')
  const [customTitle, setCustomTitle] = useState(initialQuery ?? '')
  const [customBusy, setCustomBusy] = useState(false)
  const customInput = useRef<HTMLInputElement>(null)
  const [customError, setCustomError] = useState('')
  const [backfillBusyId, setBackfillBusyId] = useState<number | null>(null)
  const [backfillError, setBackfillError] = useState('')
  // 每次改词 / 切换来源都递增，晚到的响应只落在发起它的那一轮，保持新结果优先。
  const requestIdRef = useRef(0)
  const searchController = useRef<AbortController | null>(null)
  const cancelSearch = (): void => {
    requestIdRef.current++
    searchController.current?.abort()
    searchController.current = null
  }
  useEffect(() => () => cancelSearch(), [])
  // 来源只描述结果从哪来；模式描述用户当前正在看哪一路。
  const [source, setSource] = useState<'local' | 'learned' | 'online' | undefined>()
  const [onlineError, setOnlineError] = useState('')
  const [builtAt, setBuiltAt] = useState(0) // 索引生成时间，用来提示「同步是不是挂了」

  // 开弹窗就先问一次索引状态（q 为空 = 只回统计、不搜也不联网）。
  // 不等用户输入才知道 —— 「索引没生成」和「同步挂了」都该进门就看见。
  useEffect(() => {
    const controller = new AbortController()
    searchAnime('', 'local', controller.signal)
      .then((r) => {
        setReady(r.ready)
        setBuiltAt(r.builtAt ?? 0)
      })
      .catch(() => {
        /* 状态查不到就不提示，别让它盖住正常搜索 */
      })
    return () => controller.abort()
  }, [])
  const [addStatus, setAddStatus] = useState<ReadonlyMap<number, SearchTrackAddStatus>>(() => new Map())
  useLayoutEffect(() => watchSearchTrackAdds(account, setAddStatus), [account])

  useLayoutEffect(() => {
    customInput.current?.focus()
  }, [customBusy])

  useLayoutEffect(() => {
    if (!completedSearch || completedSearch.id !== requestIdRef.current) return
    const { q, mode, started, startedAt, inputWaitMs, readyMs, sortMs, count } = completedSearch
    // layout effect 只能证明结果 DOM 已提交，不能当成屏幕已经绘制完成。
    reportSlowSearch(q, mode, 'committed', performance.now() - started, { startedAt, inputWaitMs, readyMs, sortMs, count })
  }, [completedSearch])

  const finishSearch = (id: number, r: Awaited<ReturnType<typeof searchAnime>>): number => {
    if (id !== requestIdRef.current) return 0
    const sortingAt = performance.now()
    const sorted = [...r.data].sort((a, b) => {
      const aYear = resultYear(a)
      const bYear = resultYear(b)
      if (aYear === bYear) return 0
      if (aYear === null) return -1
      if (bYear === null) return 1
      return bYear - aYear
    })
    const sortMs = performance.now() - sortingAt
    setReady(r.ready)
    setResults(sorted)
    setSource(r.source)
    setOnlineError(r.onlineError ?? '')
    if (r.builtAt) setBuiltAt(r.builtAt)
    setLoading(false)
    return sortMs
  }

  const runSearch = (raw: string, nextMode: AnimeSearchMode, triggeredAt = performance.now()): void => {
    const q = raw.trim()
    if (!q || composingRef.current) return
    cancelSearch()
    const id = requestIdRef.current
    const controller = new AbortController()
    searchController.current = controller
    setMode(nextMode)
    setResults([])
    setSource(undefined)
    setOnlineError('')
    setBackfillError('')
    setLoading(true)
    const startedAt = performance.now()
    const wallStartedAt = Date.now()
    const inputWaitMs = startedAt - triggeredAt
    const request = nextMode === 'online' ? searchAnimeOnline(q, controller.signal) : searchAnime(q, 'local', controller.signal)
    let pendingReported = false
    const pendingTimer = window.setTimeout(() => {
      if (id !== requestIdRef.current) return
      pendingReported = true
      reportSlowSearch(q, nextMode, 'pending', SLOW_SEARCH_MS)
    }, SLOW_SEARCH_MS)
    const settle = (outcome: 'ok' | 'fail'): void => {
      window.clearTimeout(pendingTimer)
      if (id !== requestIdRef.current) return
      const ms = performance.now() - startedAt
      if (pendingReported || ms >= SLOW_SEARCH_MS) reportSlowSearch(q, nextMode, outcome, ms)
    }
    void request
      .then((r) => {
        settle('ok')
        if (id !== requestIdRef.current) return
        const readyMs = performance.now() - startedAt
        const sortMs = finishSearch(id, r)
        setCompletedSearch({ id, q, mode: nextMode, started: startedAt, startedAt: wallStartedAt, inputWaitMs, readyMs, sortMs, count: r.data.length })
      })
      .catch((error: unknown) => {
        settle('fail')
        if (id !== requestIdRef.current) return
        setResults([])
        setOnlineError(error instanceof Error ? error.message : ADD_COPY.network)
        setLoading(false)
      })
  }

  const openCustom = (): void => {
    composingRef.current = false
    setComposing(false)
    setCustomError('')
    setCustomTitle(query.trim())
    setTab('custom')
    cancelSearch()
    setResults([])
    setSource(undefined)
    setOnlineError('')
    setLoading(false)
  }

  const openSearch = (): void => {
    if (tab === 'search') return
    setTab('search')
    setCustomError('')
    setMode('local')
    setOnlineError('')
    setBackfillError('')
    setLoading(!!query.trim())
  }

  const submitCustom = (): void => {
    const title = customTitle.trim()
    if (!title) {
      setCustomError(ADD_COPY.customEmpty)
      return
    }
    setCustomBusy(true)
    setCustomError('')
    void onAddCustom(title)
      .then(() => {
        setCustomTitle('')
        setQuery('')
      })
      .catch((error: unknown) => {
        setCustomError(error instanceof Error ? error.message : '这条手帐没贴好……')
      })
      .finally(() => setCustomBusy(false))
  }

  const backfillHit = (hit: AnimeHit): void => {
    if (!backfill || !onBackfill || backfillBusyId != null) return
    setBackfillError('')
    setBackfillBusyId(hit.bgmId)
    void onBackfill(backfill.customBgmId, hit)
      .catch((error: unknown) => {
        setBackfillError(error instanceof Error ? error.message : '回填没有完成……')
      })
      .finally(() => setBackfillBusyId(null))
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // 默认搜索只翻离线目录；停手 300ms 再打接口，别每个键都发。
  useEffect(() => {
    if (tab !== 'search' || composing) return
    const q = query.trim()
    if (!q) {
      cancelSearch()
      setResults([])
      setSource(undefined)
      setOnlineError('')
      setLoading(false)
      return
    }
    const timer = setTimeout(() => runSearch(q, 'local', inputAt.current), 300)
    return () => clearTimeout(timer)
  }, [query, tab, composing])

  const onQueryChange = (value: string): void => {
    // 换词即回到默认离线路；先作废上一轮在线请求，避免它在防抖期间回写旧词结果。
    cancelSearch()
    inputAt.current = performance.now()
    setQuery(value)
    setMode('local')
    setResults([])
    setSource(undefined)
    setOnlineError('')
    setBackfillError('')
    setLoading(!!value.trim())
  }

  const q = query.trim()
  const staleDays = builtAt ? Math.floor((Date.now() - builtAt) / 86400000) : 0

  return (
    <div
      className="dlg-backdrop open"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div role="dialog" aria-modal="true" aria-label={backfill ? '回填 BGM' : '加番'} className="dlg dlg-add">
        <span className="tape tl teal" />
        <button type="button" className="dlg-close" onClick={onClose} aria-label="关闭" title="关闭">
          <Ic name="x" cls="ic" />
        </button>

        <h3 className="dlg-title">{backfill ? '回填 BGM' : finding ? ADD_COPY.findTitle : '加番'}</h3>
        <p className="dlg-sub">{backfill ? ADD_COPY.backfillSubtitle : finding ? ADD_COPY.findSubtitle : ADD_COPY.subtitle}</p>

        {!finding && <div className={`add-mode-tabs${backfill ? ' is-backfill' : ''}`} role="tablist" aria-label="选择加番方式">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'search'}
            aria-controls="addSearchPanel"
            className={`add-mode-tab${tab === 'search' ? ' on' : ''}`}
            onClick={openSearch}
          >
            <Ic name="search" cls="ic ic-sm" />
            {ADD_COPY.searchTab}
          </button>
          {!backfill && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'custom'}
              aria-controls="customAddPanel"
              className={`add-mode-tab${tab === 'custom' ? ' on' : ''}`}
              title="先按番名记一条手帐"
              onClick={openCustom}
            >
              <Ic name="plus" cls="ic ic-sm" />
              {ADD_COPY.customTab}
            </button>
          )}
        </div>}

        {tab === 'search' && (
          <div className="add-search-panel-head">
            <div className="add-search-row mb16">
              <div className="searchbar" style={{ maxWidth: 'none' }}>
                <Ic name="search" cls="ic" />
                <input
                  autoFocus
                  spellCheck={false}
                  autoComplete="off"
                  value={query}
                  onChange={(e) => onQueryChange(e.target.value)}
                  onCompositionStart={() => {
                    composingRef.current = true
                    setComposing(true)
                    cancelSearch()
                  }}
                  onCompositionEnd={(e) => {
                    composingRef.current = false
                    setComposing(false)
                    onQueryChange(e.currentTarget.value)
                  }}
                  aria-label="搜索要贴进手帐的番剧"
                  placeholder={ADD_COPY.searchPlaceholder}
                />
              </div>
              {q && (
                <button
                  type="button"
                  className={`btn btn-sm ${mode === 'online' ? 'btn-ghost' : 'btn-primary'} add-online-btn`}
                  disabled={loading || composing}
                  title={mode === 'online' ? '回到离线目录' : '想找刚更新的条目，去 Bangumi 看看'}
                  onClick={() => runSearch(q, mode === 'online' ? 'local' : 'online')}
                >
                  {mode === 'online' ? ADD_COPY.localAction : ADD_COPY.onlineAction}
                </button>
              )}
            </div>
            {backfill && onPublish && <button type="button" className="btn btn-sm shared-anime-entry" disabled={backfillBusyId != null} onClick={onPublish}>
              <Ic name="edit" cls="ic ic-sm" />补充公开资料
            </button>}
          </div>
        )}

        {/* 索引太旧 = 服务器上每周的同步任务多半挂了。不提示的话，用户只会觉得「新番搜不到」，
            跟正常的一周滞后长得一模一样，永远发现不了。10 天 = 一周档期 + 3 天容错。 */}
        {tab === 'search' && mode === 'local' && ready && staleDays >= STALE_AFTER_DAYS && (
          <p className="form-note err mb16">
            {ADD_COPY.stale(staleDays)}
          </p>
        )}

        {/* 定高结果区：弹窗尺寸不随「空搜索 / 搜到 8 条 / 没搜到」跳动 —— 输入时容器
            忽大忽小，视线要跟着窗口重新找位置 */}
        <div
          className="add-pane"
          id={tab === 'search' ? 'addSearchPanel' : 'customAddPanel'}
          role="tabpanel"
          aria-label={tab === 'search' ? ADD_COPY.searchTab : ADD_COPY.customTab}
        >
          {tab === 'custom' && !backfill ? (
            <div className="custom-add-pane">
              <div className="custom-add-seal" aria-hidden="true">先留一页</div>
              <h4>{ADD_COPY.customTitle}</h4>
              <p className="faint small">{ADD_COPY.customSubtitle}</p>
              <label className="custom-add-field">
                <span>番名</span>
                <input
                  ref={customInput}
                  autoFocus
                  value={customTitle}
                  onChange={(e) => {
                    setCustomTitle(e.target.value)
                    if (customError) setCustomError('')
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) submitCustom()
                  }}
                  placeholder={ADD_COPY.customPlaceholder}
                  aria-label="自定义番名"
                  spellCheck={false}
                  maxLength={200}
                  disabled={customBusy}
                />
              </label>
              {customError && <p className="form-note err">{customError}</p>}
              <button type="button" className="btn btn-primary custom-add-submit" onClick={submitCustom} disabled={customBusy}>
                {customBusy ? <Spinner size={14} /> : <Ic name="plus" cls="ic ic-sm" />}
                {ADD_COPY.customSubmit}
              </button>
            </div>
          ) : loading ? (
            <div className="page-state">
              <Spinner size={26} />
              <p className="faint small">{mode === 'online' ? ADD_COPY.loadingOnline : ADD_COPY.loadingLocal}</p>
            </div>
          ) : !q ? (
            <p className="faint small">
              {mode === 'local' && !ready ? ADD_COPY.noIndex : ADD_COPY.idle}
            </p>
          ) : onlineError && results.length === 0 ? (
            <p className="form-note err" role="alert">
              {onlineError}
              <br />
              <button type="button" className="link add-online-link" onClick={() => runSearch(q, mode)}>重新搜索</button>
            </p>
          ) : mode === 'local' && !ready ? (
            <p className="faint small">
              {ADD_COPY.noIndex}
            </p>
          ) : results.length === 0 ? (
            <p className="faint small">
              {mode === 'online' ? ADD_COPY.onlineNoResults(q) : ADD_COPY.noResults(q)}
              {mode === 'local' && (
                <>
                  <br />
                  <button type="button" className="link add-online-link" onClick={() => runSearch(q, 'online')}>
                    在线搜 Bangumi？
                  </button>
                </>
              )}
            </p>
          ) : (
            /* 定高列表（原型稿 #addList）：容器不随结果条数变高变矮，多出来的走竖向滚动 */
            <div id="addList">
              {backfillError && <p className="form-note err add-backfill-error">{backfillError}</p>}
              {onlineError ? <p className="form-note err" role="alert">{onlineError}</p> : source === 'online' && (
                <p className="faint small add-source-note">{ADD_COPY.online}</p>
              )}
              {results.map((h) => {
                const state = addStatus.get(h.bgmId)
                const pendingAdd = state === 'sending' || state === 'checking'
                const tracked = !pendingAdd && (trackedIds.has(h.bgmId) || state === 'confirmed')
                const actionLabel = backfill
                  ? (backfillBusyId === h.bgmId ? ADD_COPY.backfillBusy : ADD_COPY.backfillAction)
                  : state === 'sending' ? ADD_COPY.adding
                  : state === 'checking' ? ADD_COPY.checkingAdd
                  : finding ? ADD_COPY.want : ADD_COPY.add
                const year = resultYear(h)
                // 主标题要一眼可读：中文译名优先；副信息（原名 / 年份 / 评分）弱化成第二行
                const mainTitle = h.nameCn || h.name
                const shared = isSharedAnimeId(h.bgmId)
                const sub = [h.nameCn && h.name !== h.nameCn ? h.name : '', year ? `${year}年` : '', h.score > 0 ? `★ ${h.score.toFixed(1)}` : '', shared ? '用户补充' : '']
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <div key={h.bgmId} className="sugg-item add-hit">
                    <div className="add-hit-main">
                      {h.cover && <img className="add-hit-cover" alt="" loading="lazy" {...coverImageProps(h.cover)} />}
                      <div className="add-hit-text">
                        <div className="add-hit-title">{mainTitle}</div>
                        {sub && <div className="add-hit-sub">{sub}</div>}
                      </div>
                    </div>
                    <div className="add-hit-acts">
                      {finding && !shared && renderTry?.(h)}
                      <div className={backfill ? undefined : 'add-hit-write'}>
                        {tracked ? (
                          <span className="tagx mine">{ADD_COPY.tracked}</span>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={pendingAdd || backfillBusyId != null}
                            aria-busy={pendingAdd || undefined}
                            onClick={() => (backfill ? backfillHit(h) : runSearchTrackAdd(account, h))}
                          >
                            {pendingAdd || (backfill && backfillBusyId === h.bgmId) ? <Spinner size={14} /> : <Ic name="plus" cls="ic ic-sm" />}
                            {actionLabel}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
