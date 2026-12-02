import { AGENT_NAVIGATION_EVENT,takeAgentNavigation } from './agent/navigation'
// 我的追番 —— 皮肤 = 原型稿 tracks.html：等宽卡片网格（不按更新日分组，今天更新的番贴
// 「今天更新」小贴纸）、一体式步进器 + 铅笔排线进度条钉同一行、状态分段（想看/在看/看完）
// 常驻直点、纸片弹窗。便签 Toast 做操作反馈。
//
// 几条与桌面端对齐的语义(都是踩过坑定下来的,别改):
//   - `totalEpisodes == null` = **连载中**,不是 0。徽章本身就是「点这里填总集数」的入口。
//   - 进度推到满**不**自动切「看完」—— 用户填 12 不一定是看到 12,可能是「还剩 12 没看」的备忘。
//   - 「想看」首次 +1 才自动转「在看」(这个方向没有歧义)。
//   - 标签在卡片上**只读**,增删在弹窗里;BGM 标签不可编辑。
//   - 手动条目关联作品资料时，观看进度、用户标签和个人封面继续归原手帐。
//
// 页头不置顶,只有顶栏置顶。
//
// 卡片 / 列表 / 弹窗 / 在线源逻辑拆到 src/tracks/*；稀饭 / Girigiri（以后还有嗷呜 / B站）统一走
// api.ts 的 OnlineSource 适配器，这里的 state / handler / 弹窗都参数化到 `source`。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  BgmImportStatus,
  OnlineSource,
  SourceBinding,
  SourceId,
  Track,
  TrackPatch,
  TrackStatus,
  TracksLoadProgress,
  WatchMode,
} from './api'
import { SOURCES, backfillTrack, deleteTrack, importTracksFromBgm, publishTrackAnime, putTrack, sourceById, uploadTrackCover } from './api'
import { isRecentAir } from '../shared/anime-age'
import { episodeLabel, specialAt } from '../shared/episode-layout'
import type { GoodEpisodeEdit } from '../shared/good-episodes'
import { isSharedAnimeId } from '../shared/shared-anime'
import { auth, useAuth } from './auth'
import { Ic, Spinner } from './SketchIcon'
import { toast } from './Toast'
import { GoodEpisodesModal } from './GoodEpisodesModal'
import { ReviewAssistantModal } from './reviews/ReviewAssistantModal'
import { PosterModal } from './reviews/PosterModal'
import type { PosterInput } from './reviews/poster'
import { fetchMaterial, fetchReviewsState } from './reviews/reviewsApi'
import {
  loadTracks,
  mergeTrack,
  reloadTracks,
  runGoodEpisodeMutation,
  runTracksMutation,
  runTrackMutation,
  saveTracksCache,
} from './tracksSync'
import { STATUS_META, allTagsOf, mainStoryTrack, tagLimitToast } from './tracks/common'
import { TrackCard } from './tracks/TrackCard'
import { reusableUserTags } from './tracks/TagInput'
import { TrackListRow } from './tracks/TrackList'
import { TrackTimeline } from './tracks/TrackTimeline'
import { SORT_OPTIONS, sortTracks, type TrackSort } from './tracks/season'
import { useSourceWatch } from './tracks/useSourceWatch'
import { BgmImportModal } from './tracks/importModal'
import { ConfirmRemoveModal, EditModal } from './tracks/editModals'
import { openFindAnime } from './FindAnime'
import { AddSearchModal, type BackfillTarget } from './tracks/addSearchModal'
import { Popover } from './Popover'
import { SketchSheet } from './SketchSheet'
import { SharedAnimeEditor } from './SharedAnimeEditor'
import { CatalogDetailsDialog } from './CatalogDetailsDialog'
import { LegacyRig, useSpriteStyle } from './sprites'
import { useIsWide } from './useMediaQuery'
import { rememberTracksNavigation, type TrackFilter, type TracksNavigationMemory } from './tracks/navigationMemory'

export type { TrackFilter } from './tracks/navigationMemory'
type TrackView = 'cards' | 'list' | 'timeline'
type AddFlow = { initialQuery?: string; backfill?: BackfillTarget }

function todayBgmId(): number {
  const d = new Date().getDay()
  return d === 0 ? 7 : d
}

let customIdCursor = 0
function nextCustomBgmId(tracks: Track[]): number {
  const used = new Set(tracks.map((t) => t.bgmId))
  let candidate = customIdCursor < 0 ? Math.min(customIdCursor, -Date.now()) : -Date.now()
  while (used.has(candidate)) candidate--
  customIdCursor = candidate - 1
  return candidate
}

/** 标题 / 别名命中(网页版没有备注字段) */
function matches(t: Track, q: string): boolean {
  if (!q) return true
  const hay = [t.title, t.titleCn, ...t.aliases].join(' ').toLowerCase()
  return hay.includes(q.toLowerCase())
}

/** 本地乐观更新 —— 跟服务端 patch 同样的夹取规则，免得手感和落库结果对不上 */
function applyLocal(t: Track, p: TrackPatch): Track {
  // updatedAt 跟服务端同语义（任何改动都刷新），乐观更新也要带上——页头「今天的功课」靠它当场划掉
  const next = { ...t, ...p, updatedAt: Date.now() } as Track
  const total = 'totalEpisodes' in p ? p.totalEpisodes ?? null : t.totalEpisodes
  if ('totalEpisodes' in p) {
    next.episodeTotalManual = true
    if (total !== t.totalEpisodes) delete next.episodeLayout
  }
  if (total != null && next.episode > total) next.episode = total
  return next
}

export function TracksPage({ navigation }: { navigation: TracksNavigationMemory }): JSX.Element {
  const { user, ready, error: authError } = useAuth()
  const [publishing, setPublishing] = useState<number | null>(null)
  const [sharedDetails, setSharedDetails] = useState<number | null>(null)
  const [filter, setFilter] = useState<TrackFilter>(navigation.filter)
  const [query, setQuery] = useState(navigation.query)
  const onFilterChange = (next: TrackFilter): void => {
    rememberTracksNavigation(navigation, { filter: next })
    setFilter(next)
  }
  const onQueryChange = (next: string): void => {
    rememberTracksNavigation(navigation, { query: next })
    setQuery(next)
  }
  const [tracks, setTracks] = useState<Track[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tracksError, setTracksError] = useState<string | null>(null)
  const [loadProgress, setLoadProgress] = useState<TracksLoadProgress | null>(null)
  const [view, setView] = useState<TrackView>('cards')
  const [sort, setSortState] = useState<TrackSort>(readSort)
  const setSort = (next: TrackSort): void => {
    setSortState(next)
    try { localStorage.setItem(SORT_KEY, next) } catch { /* 无痕窗口等存不下就只在本次生效 */ }
  }
  const [tags, setTags] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<number | null>(null)
  const [confirming, setConfirming] = useState<number | null>(null)
  const [markingGood, setMarkingGood] = useState<number | null>(null)
  const [savingGoodEpisodes, setSavingGoodEpisodes] = useState<ReadonlySet<number>>(new Set())
  const [writingReview, setWritingReview] = useState<number | null>(null)
  const [poster, setPoster] = useState<PosterInput | null>(null)
  const [posterBusy, setPosterBusy] = useState(false)
  // 在线源绑定：source → (bgmId → {id,name})。加载时一次拿齐，绑过的源「继续看」直接开。
  const { bindings, locating, continueWatch, startSearch, modals: watchModals } = useSourceWatch(setError)
  const [adding, setAdding] = useState<AddFlow | null>(null) // 加番搜索弹窗
  const [importOpen, setImportOpen] = useState(false)
  const today = useMemo(todayBgmId, [])

  useEffect(() => {
    if (!user || !tracks) return
    const receive = (): void => {
      const action = takeAgentNavigation(user.id)
      if (!action) return
      if (action.kind === 'search') {
        if (loadProgress) { toast('追番列表尚未加载完整'); return }
        setAdding({}); return
      }
      const track = tracks.find(item => item.bgmId === action.bgmId)
      if (!track) { toast('先在我的追番里找到这部番，再打开这个入口吧'); return }
      if (action.kind === 'review') {
        if (track.bgmId > 0 && (track.status === 'watching' || track.status === 'done')) setWritingReview(track.bgmId)
        else toast('在看或看完的番，才可以打开点评助手')
      } else if (track.bgmId > 0) startSearch({source:action.source,track,mode:'online',agentAction:action.actionId})
    }
    receive()
    window.addEventListener(AGENT_NAVIGATION_EVENT,receive)
    return () => window.removeEventListener(AGENT_NAVIGATION_EVENT,receive)
  },[user,tracks,loadProgress])


  // 秒开缓存 + 后台校验:缓存先渲染,服务器响应随后整份校正。缓存只是首屏优化
  // **不能覆盖**同一账号在另一台设备上已经落库的新状态。
  useEffect(() => {
    if (!ready) return
    setSavingGoodEpisodes(new Set())
    if (!user) {
      setTracks([])
      setTracksError(null)
      setLoadProgress(null)
      return
    }
    setTracks(null)
    setTracksError(null)
    setLoadProgress(null)
    const stopTracks = loadTracks(user.username, setTracks, setTracksError, setLoadProgress, saved => {
      setTracks(prev => prev ? mergeTrack(prev, saved) : prev)
    }, (id, { goodEpisodes, goodEpisodeNotes }, saving) => {
      setTracks(prev => prev && prev.map(track => track.bgmId === id ? { ...track, goodEpisodes, goodEpisodeNotes } : track))
      setSavingGoodEpisodes(prev => {
        if (prev.has(id) === saving) return prev
        const next = new Set(prev)
        if (saving) next.add(id)
        else next.delete(id)
        return next
      })
    })
    return () => {
      stopTracks()
    }
  }, [ready, user])

  // 状态一变就同步写回缓存 —— 这样切去周历页再切回来、或下次挂载,直接复用最新状态
  // 不用再等一轮网络。
  useEffect(() => {
    if (user && tracks) saveTracksCache(user.username, tracks)
  }, [user, tracks])


  const addCustom = async (title: string): Promise<void> => {
    if (!user) throw new Error('未登录')
    const customBgmId = nextCustomBgmId(tracks ?? [])
    const optimistic: Track = {
      bgmId: customBgmId,
      status: 'plan',
      episode: 0,
      totalEpisodes: null,
      title,
      titleCn: '',
      cover: '',
      airWeekday: 0,
      airDate: '',
      score: 0,
      bgmTags: [],
      userTags: [],
      aliases: [],
      observeCount: 0,
      subjectType: 'anime',
      goodEpisodes: [],
      goodEpisodeNotes: {},
      favorite: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    setError(null)
    setTracks((prev) => [optimistic, ...(prev ?? [])])
    toast(`『${title}』已记入手帐，可随时补充资料`)
    try {
      await runTrackMutation(user.username, customBgmId, () => putTrack(customBgmId, {
        title,
        titleCn: '',
        status: 'plan',
        episode: 0,
        totalEpisodes: null,
        cover: '',
        airWeekday: 0,
        airDate: '',
        score: 0,
      }))
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  const openBackfill = (track: Track): void => {
    const title = track.titleCn || track.title
    setAdding({ initialQuery: title, backfill: { customBgmId: track.bgmId, title } })
  }

  const adoptLinkedTrack = (customBgmId: number, updated: Track): void => {
    setTracks((prev) => {
      if (!prev) return [updated]
      if (!prev.some(t => t.bgmId === customBgmId)) return mergeTrack(prev, updated)
      return prev.filter(t => t.bgmId !== updated.bgmId).map(t => t.bgmId === customBgmId ? updated : t)
    })
    setEditing(id => id === customBgmId ? updated.bgmId : id)
    setAdding(null)
  }

  const backfill = async (customBgmId: number, bgmId: number): Promise<void> => {
    if (!user) throw new Error('未登录')
    setError(null)
    try {
      const updated = await runTracksMutation(user.username, () => backfillTrack(customBgmId, bgmId, user.id))
      adoptLinkedTrack(customBgmId, updated)
      toast(isSharedAnimeId(bgmId) ? '已关联公开资料' : `『${updated.titleCn || updated.title}』已关联 Bangumi`)
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  // +1 本地先改；写队列只在连续操作结束后合并成功响应，避免旧响应盖掉后一次点击。
  const patch = (bgmId: number, p: TrackPatch, onSaved?: (saved: Track) => void): void => {
    if (!user) return
    setError(null)
    setTracks((prev) =>
      prev ? prev.map((t) => (t.bgmId === bgmId ? applyLocal(t, p) : t)) : prev
    )
    void runTrackMutation(user.username, bgmId, () => putTrack(bgmId, p)).then(saved => {
      if (saved && auth.user?.id === user.id) onSaved?.(saved)
    }).catch((e: Error) => {
      if (auth.user?.id !== user.id) return
      if (onSaved) {
        toast(e.message, { err: true })
        return
      }
      // 标签超限（前端已拦一道，这里兜底并发写）：走便签，不挂页头红字警示条
      if (e.message.includes('标签')) tagLimitToast()
      else setError(e.message)
    })
  }

  const ownerId = user?.id
  const username = user?.username
  const editGoodEpisode = useCallback((track: Track, edit: GoodEpisodeEdit): boolean => {
    if (ownerId == null || !username || auth.user?.id !== ownerId) return false
    const title = track.titleCn || track.title
    const report = (reason: string): void => {
      let subject: string
      if (edit.kind === 'clear') subject = '清空神回标记'
      else if (edit.kind === 'mark-range') subject = '点亮区间'
      else {
        const label = specialAt(track.episodeLayout, edit.episode)
          ? episodeLabel(track.episodeLayout, edit.episode) : `第 ${edit.episode} 集`
        const action = edit.kind === 'set-note' ? '保存备注' : edit.marked ? '点亮' : '取消点亮'
        subject = `${label}${action}`
      }
      toast(`『${title}』${subject}：${reason}`, { err: true })
    }
    if (navigator.onLine === false) {
      report('没保存，网络已断开，请联网后重试')
      return false
    }
    void runGoodEpisodeMutation(username, ownerId, track, edit).catch((error: Error) => {
      if (auth.user?.id === ownerId) report(error.message)
    })
    return true
  }, [ownerId, username])

  // 本地图片上传封面 —— 不走 patch()：写入的是文件而不是字段，服务端存完盘才知道最终
  // URL（/api/tracks/<id>/cover-file），所以拿服务端返回的整条记录覆盖本地，而不是乐观先改。
  const uploadCover = async (bgmId: number, file: File): Promise<void> => {
    if (!user) return
    setError(null)
    try {
      const updated = await uploadTrackCover(bgmId, file)
      setTracks((prev) => (prev ? prev.map((t) => (t.bgmId === bgmId ? updated : t)) : prev))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  // 状态分段直点：与编辑弹窗同一入口；已是当前状态的点击不产生请求
  const setStatus = (t: Track, status: TrackStatus): void => {
    if (t.status === status) return
    const label = STATUS_META.find((m) => m.key === status)?.label ?? ''
    patch(t.bgmId, { status }, saved => {
      if (saved.status === status) toast(`『${t.titleCn || t.title}』已标为「${label}」`)
    })
  }

  const remove = (bgmId: number): void => {
    if (!user) return
    setError(null)
    const t = tracks?.find((x) => x.bgmId === bgmId)
    setTracks((prev) => (prev ? prev.filter((x) => x.bgmId !== bgmId) : prev))
    setEditing(null)
    setConfirming(null)
    if (t) toast(`已移出『${t.titleCn || t.title}』`)
    void runTrackMutation(user.username, bgmId, () => deleteTrack(bgmId))
      .catch((e: Error) => setError(e.message))
  }

  const importFromBgm = (
    bgmUserId: string,
    onProgress: (status: BgmImportStatus) => void,
  ): Promise<BgmImportStatus> => {
    if (!user) return Promise.reject(new Error('未登录'))
    setError(null)
    return runTracksMutation(user.username, () => importTracksFromBgm(bgmUserId, onProgress))
  }

  const animeTracks = useMemo(
    () => (tracks ?? []).filter((track) => (track.subjectType ?? 'anime') === 'anime'),
    [tracks],
  )

  const counts = useMemo(() => {
    if (loadProgress) return loadProgress.counts
    const c = { all: 0, watching: 0, plan: 0, considering: 0, done: 0 }
    for (const t of animeTracks) {
      c.all++
      c[t.status]++
    }
    return c
  }, [animeTracks, loadProgress])

  const filtered = useMemo(() => {
    let list = animeTracks
    if (filter !== 'all') list = list.filter((t) => t.status === filter)
    const q = query.trim()
    if (q) list = list.filter((t) => matches(t, q))
    if (tags.size) list = list.filter((t) => allTagsOf(t).some((x) => tags.has(x)))
    list = sortTracks(list, sort)
    // 默认「最近加入」时今天更新的番仍置顶；用户主动选了别的顺序就严格按那个顺序，
    // 否则按播出顺序一部部追的人会看到中间插进来几部今天更新的
    if (sort !== 'added-desc') return list
    const isToday = (t: Track) => t.airWeekday === today && t.status !== 'done' && isRecentAir(t.airDate)
    return [...list.filter(isToday), ...list.filter((t) => !isToday(t))]
  }, [animeTracks, filter, query, tags, today, sort])

  const renderKey = JSON.stringify([user?.username, filter, query, [...tags].sort(), view, sort])
  const [renderWindow, setRenderWindow] = useState({ key: '', count: 18 })
  const visibleCount = renderWindow.key === renderKey ? renderWindow.count : 18
  const moreRef = useRef<HTMLDivElement>(null)
  const showMore = (): void => setRenderWindow({ key: renderKey, count: visibleCount + 18 })
  useEffect(() => {
    const target = moreRef.current
    if (!target || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect()
        setRenderWindow({ key: renderKey, count: visibleCount + 18 })
      }
    }, { rootMargin: '600px' })
    observer.observe(target)
    return () => observer.disconnect()
  }, [renderKey, visibleCount, filtered.length])

  const reusableTags = useMemo(() => reusableUserTags(animeTracks), [animeTracks])

  const allTags = useMemo(() => {
    const m = new Map<string, number>()
    for (const t of animeTracks) for (const x of allTagsOf(t)) m.set(x, (m.get(x) ?? 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [animeTracks])

  // 「想看」中的在播番也是用户关注的更新。
  //
  // 判据是 airDate 而**不是**「总集数为空」：老番自动补上集数之后，原判据会把「有没有填集数」
  // 和「是不是在播」混为一谈 —— 新番一旦被用户手填集数就掉出当天分组，而这跟它在不在播没关系。
  // 现在两件事彻底分开：在播看 airDate，进度看 totalEpisodes。
  // 顺带修掉一个旧毛病：往季老番只要放送星期恰好是今天，过去会一直顶着「今天更新」。
  const todayIds = useMemo(
    () =>
      new Set(
        filtered
          .filter((t) => t.airWeekday === today && t.status !== 'done' && isRecentAir(t.airDate))
          .map((t) => t.bgmId),
      ),
    [filtered, today],
  )
  const todayCount = todayIds.size
  const todayLine = todayCount > 0 ? `今天有 ${todayCount} 部更新，快去看快去看！` : '今天没有更新，慢慢补番也好～'
  // 今天的功课：页头便签上手写列出今天更新的番，下面卡片里动过进度（updatedAt 是今天）就被铅笔划掉。
  // updatedAt 是服务端时间戳，换设备也算数；任何改动都会刷新它，改标签也会被当成看过。
  const homework = useMemo(() => {
    const dayStart = new Date().setHours(0, 0, 0, 0)
    return animeTracks
      .filter((t) => t.airWeekday === today && t.status !== 'done' && isRecentAir(t.airDate))
      .map((t) => ({ id: t.bgmId, title: t.titleCn || t.title, done: t.updatedAt >= dayStart }))
  }, [animeTracks, today])
  const homeworkDone = homework.length > 0 && homework.every((h) => h.done)
  const editingTrack = animeTracks.find((t) => t.bgmId === editing) ?? null
  const publishingTrack = animeTracks.find(t => t.bgmId === publishing)
  const confirmingTrack = animeTracks.find((t) => t.bgmId === confirming) ?? null
  const markingGoodTrack = animeTracks.find((t) => t.bgmId === markingGood) ?? null
  const writingReviewTrack = animeTracks.find((t) => t.bgmId === writingReview) ?? null

  async function makePoster(t: Track): Promise<void> {
    const modes = t.publishedReviews ?? []
    if (!modes.length || !user || posterBusy) return
    const mode = modes.includes('review') ? 'review' : 'recommend'
    setPosterBusy(true)
    try {
      const [state, material] = await Promise.all([fetchReviewsState(t.bgmId), fetchMaterial(t.bgmId).catch(() => null)])
      const content = state[mode].content
      if (!content) {
        toast('这篇还没发布……', { err: true })
        return
      }
      setPoster({
        cover: t.cover,
        titleCn: t.titleCn || t.title,
        titleAlt: material?.title && material.title !== (t.titleCn || t.title) ? material.title : undefined,
        mode,
        body: content.body,
        spoiler: content.spoiler,
        // 海报分数由爱心、鉴赏神回和备注共同计算；t.score 只保留给 BGM 综合分。
        scoreSignals: {
          favorite: t.favorite,
          goodEpisodeCount: t.goodEpisodes.length,
          notedEpisodeCount: Object.values(t.goodEpisodeNotes).filter((note) => typeof note === 'string' && note.trim()).length,
          totalEpisodes: t.totalEpisodes,
          watchedEpisodes: t.episode,
        },
        bgmScore: material && material.score > 0 ? material.score : t.score > 0 ? t.score : undefined,
        airDate: t.airDate || undefined,
        tags: (content.tagsShown.length
          ? content.tagsShown
          : t.userTags.length
            ? t.userTags
            : material?.tags ?? []
        ).slice(0, 6),
        publishedAt: content.publishedAt ?? undefined,
        serial: t.bgmId,
        qrUrl: `${window.location.origin}/u/${encodeURIComponent(user.username)}`,
        username: user.username,
      })
    } catch (err) {
      toast(err instanceof Error ? err.message : '海报没做成……', { err: true })
    } finally {
      setPosterBusy(false)
    }
  }

  const wide = useIsWide()
  const legacySprite = useSpriteStyle() === 'old'
  const headActions = user ? (
    <div className="row">
      <button className="btn btn-sm btn-ghost" type="button" disabled={!!loadProgress} onClick={() => setImportOpen(true)}>
        <Ic name="refresh" cls="ic ic-sm" />
        从 Bangumi 导入
      </button>
      <button className="btn btn-sm btn-primary" type="button" disabled={!!loadProgress} onClick={() => setAdding({})}>
        <Ic name="plus" cls="ic ic-sm" />
        加番
      </button>
    </div>
  ) : null

  const toolbar = (
    <div className="row mb16 trk-toolbar" style={{ flexWrap: 'wrap' }}>
        <div className="searchbar searchbar-clearable">
          <Ic name="search" cls="ic" />
          <input
            id="trkSearch"
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="在这页里搜番名…"
          />
          {query && (
            <button type="button" className="search-clear" onClick={() => onQueryChange('')} aria-label="清空搜索">
              <Ic name="x" cls="ic ic-sm" />
            </button>
          )}
        </div>
        <TagFilter all={allTags} selected={tags} onChange={setTags} />
        {view !== 'timeline' && <SortPicker value={sort} onChange={setSort} />}
        <ViewModeToggle value={view} onChange={setView} />
    </div>
  )

  return (
    <>
      <header className="sketch-hero">
        <div className="spread sketch-hero-body" style={{ alignItems: 'flex-start' }}>
          <div>
            <h1 className="title-sketch" style={{ fontSize: 34 }}>
              我的追番
            </h1>
            <p className="muted small mt8">
              {user ? (
                <>
                  在看 {counts.watching} 部
                  {todayCount > 0 && (
                    <>
                      ，今天有 <span className="hl" style={{ fontWeight: 600 }}>{todayCount} 部更新</span>
                    </>
                  )}
                </>
              ) : (
                '登录后，这一页就是你的手帐'
              )}
            </p>
          </div>
          {wide ? toolbar : headActions}
        </div>
        {!legacySprite && <SketchSheet src="/assets/pop/tracks.webp" paper="note" className={`sketch-hero-art${homework.length ? ' with-list' : ''}`}>
          {homework.length > 0 && (
            <>
              <ol className="homework">
                <li className="homework-head">今天的功课</li>
                {homework.slice(0, 4).map((h) => (
                  <li key={h.id} className={h.done ? 'done' : ''}>
                    {h.title}
                  </li>
                ))}
                {homework.length > 4 && <li className="homework-more">还有 {homework.length - 4} 部…</li>}
              </ol>
              {homeworkDone && <span className="homework-stamp">済</span>}
            </>
          )}
        </SketchSheet>}
      </header>

      {legacySprite && user && filtered.length > 0 && (
        <LegacyRig variant="inline" src="/assets/chara_03.webp" alt="山田エルフ · 官方立绘" text={todayLine} />
      )}

      {!wide && toolbar}

      <div className="tabf-row">
        {([['all', '全部'], ...STATUS_META.map((m) => [m.key, m.label])] as [TrackFilter, string][]).map(
          ([k, label]) => (
            <button
              key={k}
              type="button"
              className={`tabf${filter === k ? ' on' : ''}`}
              onClick={() => onFilterChange(k)}
            >
              {label} <span className="badge-num">{counts[k]}</span>
            </button>
          )
        )}
        {wide && headActions && <div className="trk-head-actions">{headActions}</div>}
      </div>

      {(error ?? tracksError) && (
        <p className="form-note err mt8" aria-live="polite">
          ⚠ {error ?? tracksError}
        </p>
      )}

      {loadProgress && (
        <div className="trk-load-progress" role="status">
          {loadProgress.loading ? `正在加载其余追番（${loadProgress.loaded}/${loadProgress.total}）` : `已加载 ${loadProgress.loaded}/${loadProgress.total}`}
          {!loadProgress.loading && user && <button type="button" className="link" onClick={() => reloadTracks(user.username)}>继续加载</button>}
        </div>
      )}

      {!ready || (tracks === null && !tracksError) ? (
        <div className="page-state">
          <Spinner size={36} />
          <p className="faint small">正在翻开追番手帐…</p>
        </div>
      ) : tracks === null && tracksError ? (
        <div className="page-state"><p>追番列表暂时无法读取</p>{user && <button type="button" className="btn btn-ghost" onClick={() => reloadTracks(user.username)}>重新加载</button>}</div>
      ) : !user && authError ? (
        <div className="page-state">
          <p className="form-note err">{authError}</p>
          <button className="btn btn-ghost" type="button" onClick={() => void auth.init()}>重新连接</button>
        </div>
      ) : !user ? (
        <EmptyState text="登录后就能开始追番" />
      ) : counts.all === 0 ? (
        <EmptyState text="手帐还是空的，先找一部想看的番吧">
          <div className="row empty-acts">
            <button className="btn btn-primary" type="button" onClick={openFindAnime}>
              <Ic name="search" cls="ic ic-sm" />
              找番
            </button>
            <button className="btn btn-ghost" type="button" onClick={() => setImportOpen(true)}>
              <Ic name="refresh" cls="ic ic-sm" />
              从 Bangumi 导入
            </button>
          </div>
        </EmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState text={loadProgress ? (loadProgress.loading ? '正在查找其余追番…' : '列表尚未加载完整，请继续加载') : '没有匹配的追番，换个词或清掉类型过滤试试'} />
      ) : view === 'timeline' ? (
        <TrackTimeline tracks={filtered} onOpen={setEditing} />
      ) : (
        <div className={view === 'list' ? 'trk-list' : 'trk-grid'}>
          {filtered.slice(0, visibleCount).map((t) => {
            const card = mainStoryTrack(t)
            const bound: Partial<Record<SourceId, SourceBinding>> = {}
            for (const s of SOURCES) {
              const b = bindings[s.id][t.bgmId]
              if (b) bound[s.id] = b
            }
            const locatingThis = locating?.bgmId === t.bgmId
            const onContinue = (sourceId: SourceId, mode: WatchMode, rebind?: boolean): void => {
              continueWatch(sourceById(sourceId), card, mode, rebind)
            }
            const onMarkGood = (): void => setMarkingGood(t.bgmId)
            const onBackfill = (): void => openBackfill(t)
            if (view === 'list') {
              return (
                <TrackListRow
                  key={t.bgmId}
                  t={card}
                  bound={bound}
                  locating={locatingThis}
                  onContinue={onContinue}
                  onMarkGood={onMarkGood}
                  onBackfill={onBackfill}
                  onSharedDetails={() => setSharedDetails(t.bgmId)}
                  canEditExternalWatch={user.admin}
                />
              )
            }
            return (
              <TrackCard
                key={t.bgmId}
                tagChoices={reusableTags}
                t={card}
                isToday={todayIds.has(t.bgmId)}
                bound={bound}
                locating={locatingThis}
                onContinue={onContinue}
                onPatch={patch}
                onStatus={(s) => setStatus(t, s)}
                onEdit={() => setEditing(t.bgmId)}
                onAskRemove={() => setConfirming(t.bgmId)}
                onMarkGood={onMarkGood}
                onBackfill={onBackfill}
                onSharedDetails={() => setSharedDetails(t.bgmId)}
                canEditExternalWatch={user.admin}
                onWriteReview={() => setWritingReview(t.bgmId)}
                onMakePoster={t.publishedReviews?.length ? () => void makePoster(t) : undefined}
                posterBusy={posterBusy}
              />
            )
          })}
          {visibleCount < filtered.length && (
            <div ref={moreRef} className="trk-more">
              {typeof IntersectionObserver === 'undefined' && (
                <button type="button" className="btn btn-ghost" onClick={showMore}>加载更多</button>
              )}
            </div>
          )}
        </div>
      )}

      {legacySprite && user && filtered.length > 0 && (
        <div className="rig-slot">
          <LegacyRig variant="box" src="/assets/chara_03.webp" alt="山田エルフ · 官方立绘" text={todayLine} />
        </div>
      )}

      {editingTrack && !adding && (
        <EditModal
          t={mainStoryTrack(editingTrack)}
          tagChoices={reusableTags}
          onPatch={patch}
          onUploadCover={uploadCover}
          onBackfill={() => openBackfill(editingTrack)}
          onPublish={() => { setPublishing(editingTrack.bgmId); setEditing(null) }}
          onSharedDetails={() => { setSharedDetails(editingTrack.bgmId); setEditing(null) }}
          canEditExternalWatch={user?.admin === true}
          onClose={() => setEditing(null)}
        />
      )}


      {watchModals}

      {adding && user && publishing === null && (
        <AddSearchModal
          key={`${user.id}:${adding.backfill?.customBgmId ?? 'new'}`}
          account={user}
          trackedIds={new Set(animeTracks.map((t) => t.bgmId))}
          onAddCustom={addCustom}
          initialQuery={adding.initialQuery}
          backfill={adding.backfill}
          onBackfill={(privateId, hit) => backfill(privateId, hit.bgmId)}
          onPublish={adding.backfill ? () => setPublishing(adding.backfill!.customBgmId) : undefined}
          onClose={() => setAdding(null)}
        />
      )}

      {publishingTrack && user && <SharedAnimeEditor title={publishingTrack.titleCn || publishingTrack.title}
        seed={{ title: publishingTrack.titleCn || publishingTrack.title,
          originalTitle: publishingTrack.titleCn && publishingTrack.titleCn !== publishingTrack.title ? publishingTrack.title : '',
          date: publishingTrack.airDate, episodes: publishingTrack.totalEpisodes }}
        onClose={() => setPublishing(null)}
        onUseExisting={id => backfill(publishingTrack.bgmId, id)}
        onPublish={async (fields, cover) => {
          const updated = await runTracksMutation(user.username, () => publishTrackAnime(publishingTrack.bgmId, user.id, fields, cover))
          adoptLinkedTrack(publishingTrack.bgmId, updated)
          toast('公开资料已发布')
        }} />}

      {sharedDetails !== null && <CatalogDetailsDialog id={sharedDetails} canTrack={false} tracked trackError={null}
        onClose={() => setSharedDetails(null)} onSharedSaved={() => { if (user) reloadTracks(user.username) }} />}

      {importOpen && user && (
        <BgmImportModal
          initialUserId={user.bgmUid}
          onImport={importFromBgm}
          onClose={() => setImportOpen(false)}
        />
      )}

      {confirmingTrack && (
        <ConfirmRemoveModal
          t={confirmingTrack}
          onConfirm={() => remove(confirmingTrack.bgmId)}
          onClose={() => setConfirming(null)}
        />
      )}

      {markingGoodTrack && (
        <GoodEpisodesModal key={markingGoodTrack.bgmId} t={markingGoodTrack} saving={savingGoodEpisodes.has(markingGoodTrack.bgmId)}
          onEdit={editGoodEpisode} onClose={() => setMarkingGood(null)} />
      )}

      {writingReviewTrack && (
        <ReviewAssistantModal track={writingReviewTrack} onClose={() => setWritingReview(null)} />
      )}

      {poster && (
        <PosterModal input={poster} fileTitle={poster.titleCn} onClose={() => setPoster(null)} />
      )}
    </>
  )
}

// ── 类型过滤 ───────────────────────────────────────────────────────────────────
function TagFilter({
  all,
  selected,
  onChange,
}: {
  all: [string, number][]
  selected: Set<string>
  onChange: (s: Set<string>) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [tagQuery, setTagQuery] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const tagSearch = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) {
      setTagQuery('')
      return
    }
    const focusTimer = window.setTimeout(() => tagSearch.current?.focus(), 0)
    return () => window.clearTimeout(focusTimer)
  }, [open])

  const toggle = (t: string): void => {
    const next = new Set(selected)
    next.has(t) ? next.delete(t) : next.add(t)
    onChange(next)
  }

  const visibleTags = useMemo(() => {
    const q = tagQuery.trim().toLowerCase()
    return q ? all.filter(([tag]) => tag.toLowerCase().includes(q)) : all
  }, [all, tagQuery])

  return (
    <div ref={box} className={`dd-host${open ? ' open' : ''}`}>
      <button
        type="button"
        className="dd-trigger"
        style={{ minWidth: 128 }}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="dd-val">类型</span>
        {/* invisible 不用 hidden —— hidden 脱离文档流，角标一出现就把按钮撑宽（AGENTS：
            临时状态要留常驻空位，两态盒子尺寸不变） */}
        <span className="tagx mine" style={{ visibility: selected.size ? 'visible' : 'hidden' }}>
          {selected.size}
        </span>
        <Ic name="chev" cls="ic" />
      </button>

      <Popover anchor={box} open={open} onClose={() => setOpen(false)} matchWidth maxHeight={360} className="dd dd-tag-filter">
        <>
          <div className="tag-filter-search">
            <Ic name="search" cls="ic ic-sm" />
            <input
              ref={tagSearch}
              type="text"
              value={tagQuery}
              onChange={(e) => setTagQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false) }}
              placeholder="搜标签…"
              aria-label="搜索标签"
              autoComplete="off"
              spellCheck={false}
            />
            {tagQuery && (
              <button type="button" className="tag-filter-clear-search" onClick={() => setTagQuery('')} aria-label="清空标签搜索">
                <Ic name="x" cls="ic ic-sm" />
              </button>
            )}
          </div>

          <div className="tag-filter-list">
            {all.length === 0 ? (
              <p className="sugg-note">还没有标签</p>
            ) : visibleTags.length === 0 ? (
              <p className="sugg-note">没有匹配的标签</p>
            ) : (
              visibleTags.map(([t, n]) => (
                <button key={t} type="button" className={`dd-item${selected.has(t) ? ' on' : ''}`} onClick={() => toggle(t)}>
                  <span className={`dd-check${selected.has(t) ? ' on' : ''}`}>
                    {selected.has(t) && <Ic name="check" cls="ic ic-sm" />}
                  </span>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t}
                  </span>
                  <span className="faint">{n}</span>
                </button>
              ))
            )}
          </div>

          {selected.size > 0 && (
            <button type="button" className="dd-item tag-filter-clear-all" onClick={() => onChange(new Set())}>
              清空过滤
            </button>
          )}
        </>
      </Popover>
    </div>
  )
}

// ── 排序 ──────────────────────────────────────────────────────────────────────
const SORT_KEY = 'tracks.sort'
function readSort(): TrackSort {
  try {
    const saved = localStorage.getItem(SORT_KEY)
    if (SORT_OPTIONS.some(([k]) => k === saved)) return saved as TrackSort
  } catch { /* 读不到存储就用默认 */ }
  return 'added-desc'
}

function SortPicker({ value, onChange }: { value: TrackSort; onChange: (v: TrackSort) => void }): JSX.Element {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  return (
    <div ref={box} className={`dd-host trk-sort${open ? ' open' : ''}`}>
      <button type="button" className="dd-trigger" aria-label="排序" onClick={() => setOpen((v) => !v)}>
        <Ic name="sort" cls="ic ic-sm" />
        <span className="dd-val">{SORT_OPTIONS.find(([k]) => k === value)?.[1]}</span>
        <Ic name="chev" cls="ic" />
      </button>
      <Popover anchor={box} open={open} onClose={() => setOpen(false)} matchWidth maxHeight={260} className="dd">
        {SORT_OPTIONS.map(([k, label]) => (
          <button key={k} type="button" className={`dd-item${value === k ? ' on' : ''}`} onClick={() => { onChange(k); setOpen(false) }}>
            <span>{label}</span>
            {value === k && <Ic name="check" cls="ic ic-sm" />}
          </button>
        ))}
      </Popover>
    </div>
  )
}

// ── 查看方式 ──────────────────────────────────────────────────────────────────
function ViewModeToggle({
  value,
  onChange,
}: {
  value: TrackView
  onChange: (value: TrackView) => void
}): JSX.Element {
  return (
    <div className="view-mode" role="group" aria-label="追番查看方式">
      <button type="button" className={value === 'cards' ? 'on' : ''} aria-pressed={value === 'cards'} onClick={() => onChange('cards')}>
        卡片
      </button>
      <button type="button" className={value === 'list' ? 'on' : ''} aria-pressed={value === 'list'} onClick={() => onChange('list')}>
        列表
      </button>
      <button type="button" className={value === 'timeline' ? 'on' : ''} aria-pressed={value === 'timeline'} onClick={() => onChange('timeline')}>
        时间线
      </button>
    </div>
  )
}

// ── 空态 ─────────────────────────────────────────────────────
function EmptyState({ text, children }: { text: string; children?: ReactNode }): JSX.Element {
  return (
    <div className="empty panel mt16">
      {useSpriteStyle() === 'old' && <img className="mascot" src="/assets/sagiri-mascot.webp" alt="" />}
      <p className="empty-text">{text}</p>
      {children}
    </div>
  )
}
