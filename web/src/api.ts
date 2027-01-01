import { bgmDisplayPath } from '../shared/cover-image'
import { fetchApi, readApi, RequestTransportError } from './request'
import { cachePeek, cacheSet } from './dataCache'
import type { DownloadPanelData, DownloadResults, DownloadSource, ManualDownloads } from '../shared/catalog-downloads'
import type { SharedAnime, SharedAnimeFields } from '../shared/shared-anime'
import type { AnimeOrder } from '../shared/anime-order'
import type { CatalogPosition } from '../shared/catalog-position'
import type { GoodEpisodeBatch, GoodEpisodeReceipt, GoodEpisodeState } from '../shared/good-episodes'
import type { EpisodeDetails, EpisodeLayout } from '../shared/episode-layout'
// 前端与后端 server/bgm/calendar.ts 的返回结构对应。网页版前端不共享后端代码（后端有
// undici 等 Node 依赖，不能进浏览器包），这里独立声明一份同形状类型。
export interface CalendarItem {
  downloadBlocked?: boolean
  id: number
  name: string
  name_cn: string
  url: string
  cover: string
  weekly?: { start: number; end?: number }
  airDate: string
  episodes: number
  score: number
}

export interface CalendarWeekday {
  id: number
  label: string
  items: CalendarItem[]
}

export interface CalendarResult {
  data: CalendarWeekday[]
  updatedAt: number
  scheduleWarning?: string
  fromCache: boolean
}

// 只有 BGM 的 lain 图床走后端代理。手动条目允许填写其他图床 URL，不能把它们也
// 剥掉 host 后冒充 lain 路径（/files、/resource/news… 在 lain 上必然 403）。
//
// 本地上传的封面在库里存的就是同源相对路径（私有页是 /api/tracks/<id>/cover-file，
// 公开页是 /api/community/<username>/<id>/cover-file），不是绝对 URL —— `new URL()`
// 会直接抛，得在那之前放行。
export function coverUrl(raw: string, bgmId?: number): string {
  if (/^\/api\/tracks\/-?\d+\/cover-file\?v=\d+-[a-zA-Z0-9.%_~-]+$/.test(raw)) return raw
  if (
    (raw.startsWith('/api/tracks/') || raw.startsWith('/api/community/'))
    && raw.endsWith('/cover-file')
  ) return raw
  if (/^\/api\/catalog\/-?\d+\/cover-file(?:\?v=[0-9a-f-]+)?$/.test(raw)) return raw
  try {
    const url = new URL(raw)
    if (url.username || url.password) return ''
    if (url.hostname === 'bkimg.cdn.bcebos.com' && Number.isSafeInteger(bgmId) && bgmId! > 0) {
      return `/api/subject-cover/${bgmId}`
    }
    if (url.hostname === 'lain.bgm.tv') return `/api/cover${bgmDisplayPath(url.pathname)}`
    if (url.protocol === 'http:') url.protocol = 'https:'
    return url.protocol === 'https:' ? url.toString() : ''
  } catch {
    return ''
  }
}

export function coverImageProps(raw: string, bgmId?: number): { referrerPolicy?: 'no-referrer'; src: string } {
  const src = coverUrl(raw, bgmId)
  // B 站图片 CDN 对带本站来源的封面请求返回 403，直接打开同一 URL 则正常
  return { referrerPolicy: /^https:\/\/i\d+\.hdslb\.com\//.test(src) ? 'no-referrer' : undefined, src }
}

export interface CatalogItem {
  votes?: number
  downloadBlocked?: boolean
  bgmId: number
  name: string
  nameCn: string
  date: string
  score: number
  eps: number
  tags: string[]
  cover: string
  shared?: { canEdit: boolean }
  edited?: { nameCn: boolean; tags: boolean; cover: boolean }
}

export interface CatalogResult { ready: boolean; total: number; items: CatalogItem[]; covered: number; admin: boolean; restrictedCatalog?: boolean; genres: string[]; planningReady?: boolean; position?: CatalogPosition | null; locate?: string }

export interface RelatedAnimeResult { ready: boolean; source: CatalogItem; items: (CatalogItem & { relation: string })[]; truncated: boolean }

export async function fetchRelatedAnime(id: number, signal: AbortSignal): Promise<RelatedAnimeResult> {
  const response = await fetchApi(`/api/catalog/${id}/related`, { signal }, 10_000)
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error || `关联作品读取失败（HTTP ${response.status}）`)
  }
  return response.json() as Promise<RelatedAnimeResult>
}

export interface CatalogDetails { item: CatalogItem; aliases: string[]; endDate: string; summary: string; summaryStatus: 'available' | 'empty' | 'unavailable' }

export function fetchCatalogDetails(bgmId: number, signal: AbortSignal): Promise<CatalogDetails> {
  return readApi(`/api/catalog/${bgmId}/details`, { signal }, async res => {
    const body = await res.json() as CatalogDetails & { error?: string }
    if (!res.ok) throw new Error(body.error || `作品资料读取失败（HTTP ${res.status}）`)
    return body
  }, 15_000)
}

export class DownloadConflict extends Error {}
async function catalogDownloadApi<T>(id: number, query: URLSearchParams, init: RequestInit, season?: string): Promise<T> {
  if (season) query.set('season', season)
  const search = query.toString()
  return readApi(`/api/catalog/${id}/downloads${search ? '?' + search : ''}`, init, async res => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string }
      if (res.status === 409 && init.method === 'PUT') throw new DownloadConflict(body.error)
      throw new Error(body.error || `下载资源请求失败（HTTP ${res.status}）`)
    }
    return res.json() as Promise<T>
  }, 40_000)
}
export function fetchDownloadReleases(id: number, source: DownloadSource, page: number, signal: AbortSignal, season?: string, keywords?: string[]): Promise<DownloadResults> {
  const query = new URLSearchParams({ source, page: String(page) })
  for (const word of keywords ?? []) query.append('keyword', word)
  return catalogDownloadApi(id, query, { signal }, season)
}
export const fetchManualDownloads = (id: number, signal: AbortSignal, season?: string): Promise<DownloadPanelData> =>
  catalogDownloadApi(id, new URLSearchParams(), { signal }, season)
export const saveManualDownloads = (id: number, data: ManualDownloads, season?: string): Promise<DownloadPanelData> =>
  catalogDownloadApi(id, new URLSearchParams(), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }, season)
async function catalogEdit(path: string, init: RequestInit): Promise<CatalogItem> {
  const res = await fetch(`/api/catalog/${path}`, init)
  const body = (await res.json().catch(() => ({}))) as { error?: string; item?: CatalogItem | null }
  if (!res.ok || !body.item) throw new Error(body.error || `保存失败（HTTP ${res.status}）`)
  return body.item
}

// null = 恢复成索引里的
export function saveCatalogText(bgmId: number, patch: { nameCn: string | null; tags: string[] | null }): Promise<CatalogItem> {
  return catalogEdit(String(bgmId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
}

export function uploadCatalogCover(bgmId: number, file: File): Promise<CatalogItem> {
  const form = new FormData()
  form.append('file', file)
  return catalogEdit(`${bgmId}/cover`, { method: 'POST', body: form })
}

export function saveCatalogCoverUrl(bgmId: number, url: string): Promise<CatalogItem> {
  return catalogEdit(`${bgmId}/cover`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) })
}

export function clearCatalogCover(bgmId: number): Promise<CatalogItem> {
  return catalogEdit(`${bgmId}/cover`, { method: 'DELETE' })
}

export interface CatalogGenre { tag: string; count: number; visible: boolean }

async function catalogGenres(init?: RequestInit): Promise<CatalogGenre[]> {
  const res = await fetch('/api/catalog/genres', init)
  const body = (await res.json().catch(() => ({}))) as { error?: string; genres?: CatalogGenre[] }
  if (!res.ok || !body.genres) throw new Error(body.error || `读取题材失败（HTTP ${res.status}）`)
  return body.genres
}

export function fetchCatalogGenres(signal?: AbortSignal): Promise<CatalogGenre[]> {
  return catalogGenres({ signal })
}

export function saveCatalogGenres(genres: { tag: string; visible: boolean }[]): Promise<CatalogGenre[]> {
  return catalogGenres({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ genres }) })
}

export async function fetchCatalog(params: { q: string; locate?: string; year: number; sort: AnimeOrder; offset: number; limit: number; include?: string[]; exclude?: string[]; maxEps?: number; finished?: boolean; around?: number[]; missingCovers?: boolean }, signal?: AbortSignal): Promise<CatalogResult> {
  const query = new URLSearchParams({ q: params.q, year: String(params.year), sort: params.sort, offset: String(params.offset), limit: String(params.limit) })
  const locate = params.locate?.trim().slice(0, 80)
  if (locate) query.set('locate', locate)
  if (params.maxEps) query.set('maxEps', String(params.maxEps))
  if (params.finished) query.set('finished', '1')
  if (params.include?.length) query.set('include', JSON.stringify(params.include))
  if (params.exclude?.length) query.set('exclude', JSON.stringify(params.exclude))
  if (params.around) query.set('around', JSON.stringify(params.around))
  if (params.missingCovers) query.set('missingCovers', '1')
  return readApi(`/api/catalog?${query}`, { signal, priority: 'high' }, async res => {
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null
      const code = typeof body?.code === 'string' ? body.code : ''
      if (typeof body?.error === 'string' && body.error) throw new Error(code ? `${body.error}（${code}）` : body.error)
      if (code) throw new Error(`${code}（HTTP ${res.status}）`)
      const message = res.status === 429 ? '目录请求过于频繁，请稍后再试'
        : res.status === 504 ? '目录服务响应超时'
        : res.status >= 500 ? '目录服务暂时不可用' : '目录请求失败'
      throw new Error(`${message}（HTTP ${res.status}）`)
    }
    const result = await res.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) throw new Error('目录返回的数据无法读取', { cause: error })
      throw error
    }) as CatalogResult
    if (!result || typeof result.ready !== 'boolean' || !Number.isSafeInteger(result.total) || result.total < 0 || !Array.isArray(result.items)) {
      throw new Error('目录返回的数据不完整')
    }
    if (locate && result.locate !== locate) throw new Error('定位搜索暂不可用，请刷新后再试')
    if (!result.ready) throw new Error('番剧目录暂未就绪')
    if (!params.around && result.items.length === 0 && result.total > params.offset) throw new Error('没有收到这一批番剧')
    return result
  }, 12_000)
}

export const CALENDAR_TTL = 7 * 24 * 60 * 60_000
type CalendarMode = 'open' | 'snapshot' | 'force'
const pendingCalendars = new Map<string, Promise<CalendarResult>>()

let prefetchedCalendar: Promise<CalendarResult> | undefined

export function fetchCalendar(mode: CalendarMode, current?: CalendarResult): Promise<CalendarResult> {
  if (mode === 'open' && prefetchedCalendar) {
    const initial = prefetchedCalendar
    prefetchedCalendar = undefined
    if (!current) return initial
  }
  const params = new URLSearchParams()
  if (mode === 'force') params.set('force', '1')
  else if (mode === 'snapshot' || (current && Date.now() - current.updatedAt < CALENDAR_TTL)) params.set('snapshot', '1')
  if (current) params.set('since', String(current.updatedAt))
  const url = '/api/calendar' + (params.size ? '?' + params : '')
  const pending = pendingCalendars.get(url)
  if (pending) return pending
  const run = fetch(url, { cache: 'no-store' }).then(async res => {
    if (res.status === 204 && current) return current
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(body.error || `HTTP ${res.status}`)
    }
    const result = await res.json() as CalendarResult
    const saved = cachePeek<CalendarResult>('calendar')
    if (saved && saved.updatedAt > result.updatedAt) return saved
    if (current && current.updatedAt > result.updatedAt) return current
    cacheSet('calendar', result)
    return result
  }).finally(() => pendingCalendars.delete(url))
  pendingCalendars.set(url, run)
  return run
}

export function prefetchCalendar(): void {
  if (cachePeek<CalendarResult>('calendar')) return
  prefetchedCalendar = fetchCalendar('open')
  // 首屏挂载后接管同一次失败，避免预取失败又立即重发
  void prefetchedCalendar.catch(() => undefined)
}

export interface SeasonSummary {
  key: string
  year: number
  /** 0 冬(1月) 1 春(4月) 2 夏(7月) 3 秋(10月) */
  q: number
  /** 还没存过的往期季度是 null，点开时服务端才去 BGM 翻 */
  count: number | null
  updatedAt: number | null
  current: boolean
  derived: boolean
}

export interface SeasonResult {
  key: string
  data: CalendarWeekday[]
  updatedAt: number
  current: boolean
  /** 按首播日推算补出来的，不是当季周历原样 */
  derived: boolean
}

async function seasonError(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => ({}))) as { error?: string }
  return new Error(body.error || `HTTP ${res.status}`)
}

export async function fetchSeasons(): Promise<SeasonSummary[]> {
  const res = await fetch('/api/calendar/seasons')
  if (!res.ok) throw await seasonError(res)
  return ((await res.json()) as { seasons: SeasonSummary[] }).seasons
}

export async function fetchSeason(key: string): Promise<SeasonResult> {
  const res = await fetch(`/api/calendar/seasons/${encodeURIComponent(key)}`)
  if (!res.ok) throw await seasonError(res)
  return res.json() as Promise<SeasonResult>
}

// ── 追番 ───────────────────────────────────────────────────────────────────────
// `considering`(观望) = 「候补，看看再说」，与 `plan`(想看，已决定追)是两件事，别合并
export type TrackStatus = 'watching' | 'plan' | 'considering' | 'done'
export type TrackSubjectType = 'anime' | 'manga' | 'novel' | 'other'

export interface Track {
  votes?: number
  downloadBlocked?: boolean
  // 正数 = BGM 条目；负数 = 尚未对上 BGM 的手动条目。
  bgmId: number
  status: TrackStatus
  episode: number
  /** null = 连载中（跟 app 的 totalEpisodes 同语义），**不是** 0 */
  totalEpisodes: number | null
  episodeLayout?: EpisodeLayout
  episodeTotalManual?: true
  title: string
  titleCn: string
  cover: string
  coverRevision?: string
  publicCover?: string
  airWeekday: number
  airDate: string
  score: number
  /** 来自 BGM，加追番时锁定，不可编辑 */
  bgmTags: string[]
  userTags: string[]
  aliases: string[]
  /** 观望次数 —— 只在 status='considering' 时有意义；不设上限，状态切走也不清零 */
  observeCount: number
  /** 桌面端全量同步会带漫画 / 小说；网页版追番页当前只展示 anime。 */
  subjectType: TrackSubjectType
  /** 鉴赏神回：具体集号数组（不是计数），渲染时由 compressGoodEpisodes() 折成「1、4-5、16-17」。 */
  goodEpisodes: number[]
  /** 鉴赏神回备注，键是集号，与 goodEpisodes 平行存放。取消标记某集时它的备注自动作废。 */
  goodEpisodeTimes?: import('../shared/good-episodes').EpisodeTimes
  goodEpisodeNotes: Record<number, string>
  /** 最爱程度：0-6 颗星，跟桌面端 animeTrackStore.favorite 同语义，独立存放。 */
  favorite: number
  /** 这部番已发布的点评 / 推荐（网页端自有，桌面端不碰）。空 = 没发布过。 */
  publishedReviews?: ('review' | 'recommend')[]
  /** 加入追番的时间，追番时间线按它归年份 / 季度；老记录是回填的最后修改时间 */
  createdAt: number
  updatedAt: number
}

/** 写入用的 patch —— **只带要改的字段**；没带的字段服务端保持沉默、原样不动（沉默 ≠ 置空） */
export type TrackPatch = Partial<
  Pick<Track, 'status' | 'episode' | 'totalEpisodes' | 'userTags' | 'title' | 'titleCn' | 'cover' | 'airWeekday' | 'airDate' | 'score' | 'observeCount' | 'createdAt' | 'goodEpisodes' | 'goodEpisodeNotes' | 'favorite'>
>

const FAVORITE_MAX = 6

/** 最爱值归一：夹到 0-6 的整数，跟桌面端 FAVORITE_MAX 同一套规则。 */
export function normalizeFavorite(input: number): number {
  const n = Math.floor(Number(input))
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(n, FAVORITE_MAX)
}

// ── 鉴赏神回集号工具（与桌面端 animeTrackStore 同一套规则，网页端独立声明一份） ──────

/** 鉴赏神回集号归一：去掉 ≤0 / 非整数，去重升序。 */
export function normalizeGoodEpisodes(input: number[]): number[] {
  const seen = new Set<number>()
  for (const v of input) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue
    const n = Math.floor(v)
    if (n <= 0) continue
    seen.add(n)
  }
  return [...seen].sort((a, b) => a - b)
}

/** 集号数组压成紧凑串，连续区间合并：`[1,4,5,16,17,18,19]` → 「1、4-5、16-19」。 */
export function compressGoodEpisodes(eps: number[]): string {
  const sorted = normalizeGoodEpisodes(eps)
  if (sorted.length === 0) return ''
  const groups: string[] = []
  let start = sorted[0]
  let prev = sorted[0]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]
    if (cur === prev + 1) {
      prev = cur
      continue
    }
    groups.push(start === prev ? String(start) : `${start}-${prev}`)
    start = cur
    prev = cur
  }
  groups.push(start === prev ? String(start) : `${start}-${prev}`)
  return groups.join('、')
}

interface TrackWriteOptions {
  addOnly?: boolean
  /** 服务端在线搜索签发的候选凭证；仅用于把成功新增的条目晋升到共享补充库。 */
  searchAdditionToken?: string
}

export interface TracksSnapshot {
  rev: number
  viewRev?: number
  data: Track[]
}

export type TrackCounts = Record<TrackStatus | 'all', number>
export interface TracksLoadProgress {
  loaded: number
  total: number
  counts: TrackCounts
  loading: boolean
}

export interface AnnouncementStatus {
  id: string
  muted: boolean
  authenticated: boolean
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || `HTTP ${res.status}`)
  }
  return res.json() as Promise<T>
}

/** 当前公告只返回显示偏好；正文与版本在 shared/announcement.ts，前后端共用同一 id。 */
export async function fetchAnnouncementStatus(): Promise<AnnouncementStatus> {
  return json<AnnouncementStatus>(await fetch('/api/announcements/current'))
}

export async function dismissCurrentAnnouncement(): Promise<void> {
  await json<{ ok: boolean }>(await fetch('/api/announcements/current/dismiss', { method: 'POST' }))
}

function normalizeTracksSnapshot(snapshot: TracksSnapshot): TracksSnapshot {
  if (!Number.isSafeInteger(snapshot.rev) || snapshot.rev < 0 || !Array.isArray(snapshot.data)) {
    throw new Error('追番数据响应无效')
  }
  return {
    ...snapshot,
    // 兼容字段上线前的服务端 / 缓存；缺失类别的网页记录本来就是动画。
    data: snapshot.data.map((track) => ({
      ...track,
      subjectType: ['anime', 'manga', 'novel', 'other'].includes(track.subjectType)
        ? track.subjectType
        : 'anime',
      goodEpisodes: Array.isArray(track.goodEpisodes) ? track.goodEpisodes : [],
      goodEpisodeNotes: track.goodEpisodeNotes && typeof track.goodEpisodeNotes === 'object' ? track.goodEpisodeNotes : {},
      // 兼容字段上线前缓存的旧快照；没这个字段就当作还没标过最爱。
      favorite: normalizeFavorite(Number(track.favorite) || 0),
    })),
  }
}

export async function fetchTracks(
  onPartial?: (snapshot: TracksSnapshot, progress: TracksLoadProgress) => void,
  signal?: AbortSignal,
  expectedOwner?: number,
): Promise<TracksSnapshot> {
  const headers = new Headers(expectedOwner == null ? undefined : { 'X-Tracks-Owner': String(expectedOwner) })
  if (!onPartial) return normalizeTracksSnapshot(await json<TracksSnapshot>(await fetchApi('/api/tracks', { signal, cache: 'no-store', headers })))
  headers.set('Accept', 'application/x-ndjson')
  headers.set('X-Calendar-Day', String(new Date().getDay() || 7))
  return readApi('/api/tracks', {
    signal,
    cache: 'no-store',
    headers,
  }, async response => {
    // 部署切换期间旧服务仍可返回 JSON；只消费这次响应，不追加重试。
    if (!response.ok || !response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
      return normalizeTracksSnapshot(await json<TracksSnapshot>(response))
    }
    if (!response.body) throw new Error('追番列表响应为空')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const rows = new Map<number, Track>()
    let pending = '', rev = -1, viewRev = 0, total = -1, completed = false
    const snapshot = (): TracksSnapshot => normalizeTracksSnapshot({ rev, viewRev, data: [...rows].sort((a, b) => a[0] - b[0]).map(entry => entry[1]) })
    const accept = (line: string): void => {
      const packet = JSON.parse(line) as TracksSnapshot & { total: number; counts: TrackCounts; indices: number[]; done: boolean }
      if (completed || !Number.isSafeInteger(packet.rev) || packet.rev < 0 || (packet.viewRev != null && (!Number.isSafeInteger(packet.viewRev) || packet.viewRev < 0)) || !Number.isSafeInteger(packet.total) || packet.total < 0
        || !Array.isArray(packet.data) || !Array.isArray(packet.indices) || packet.indices.length !== packet.data.length
        || !packet.counts || !['all', 'watching', 'plan', 'considering', 'done'].every(key => Number.isSafeInteger(packet.counts[key as keyof TrackCounts]) && packet.counts[key as keyof TrackCounts] >= 0)
        || (rev !== -1 && (rev !== packet.rev || viewRev !== (packet.viewRev ?? 0) || total !== packet.total))) throw new Error('追番列表分批响应无效')
      rev = packet.rev
      viewRev = packet.viewRev ?? 0
      total = packet.total
      packet.data.forEach((track, offset) => {
        const index = packet.indices[offset]
        if (!Number.isSafeInteger(index) || index < 0 || index >= total || rows.has(index)) throw new Error('追番列表分批数据重复或越界')
        rows.set(index, track)
      })
      if (packet.done) {
        if (rows.size !== total) throw new Error('追番列表传输不完整，请重新加载')
        completed = true
      } else {
        onPartial(snapshot(), { loaded: rows.size, total, counts: packet.counts, loading: true })
      }
    }
    try {
      for (;;) {
        const chunk = await reader.read()
        pending += decoder.decode(chunk.value, { stream: !chunk.done })
        let newline: number
        while ((newline = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, newline)
          pending = pending.slice(newline + 1)
          if (line) accept(line)
        }
        if (chunk.done) break
      }
      if (pending.trim() || !completed) throw new Error('追番列表传输中断，请重新加载')
      return snapshot()
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) throw new Error('追番列表传输中断或格式不完整，请重新加载', { cause: error })
      throw error
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }, 60_000)
}

export async function fetchTracksRevision(): Promise<{ rev: number; viewRev: number }> {
  const { rev, viewRev = 0 } = await json<{ rev: number; viewRev?: number }>(await fetchApi('/api/tracks/revision', { cache: 'no-store' }))
  if (!Number.isSafeInteger(rev) || rev < 0) throw new Error('追番数据版本无效')
  if (!Number.isSafeInteger(viewRev) || viewRev < 0) throw new Error('追番列表版本无效')
  return { rev, viewRev }
}

export async function putTrack(bgmId: number, patch: TrackPatch, options: TrackWriteOptions = {}): Promise<Track> {
  const res = await fetchApi(`/api/tracks/${bgmId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...patch, addOnly: options.addOnly, searchAdditionToken: options.searchAdditionToken }),
  })
  return json<Track>(res)
}

export class SearchTrackAddHttpError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
  }

  get rejected(): boolean {
    return (this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 499)
      || this.code === 'MAINTENANCE'
  }
}

let activeTrackKeepaliveBytes = 0

async function keepTrackWriteAlive<T>(body: string, send: (keepalive: boolean) => Promise<T>): Promise<T> {
  const bytes = new TextEncoder().encode(body).length
  // keepalive 共用浏览器的 64 KiB 在途限额，留出余量给其他请求。
  const keepalive = activeTrackKeepaliveBytes + bytes <= 48 * 1024
  if (keepalive) activeTrackKeepaliveBytes += bytes
  try {
    return await send(keepalive)
  } finally {
    if (keepalive) activeTrackKeepaliveBytes -= bytes
  }
}

export async function addSearchTrack(
  expectedOwner: number,
  hit: AnimeHit,
  calendar: { cover?: string; airWeekday?: number },
): Promise<Track> {
  const body = JSON.stringify({
    expectedOwner, bgmId: hit.bgmId, title: hit.name, titleCn: hit.nameCn,
    airDate: hit.date, score: hit.score, searchAdditionToken: hit.searchAdditionToken, ...calendar,
  })
  return keepTrackWriteAlive(body, keepalive => readApi('/api/tracks/add', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive,
    }, async response => {
      if (!response.ok) {
        const detail = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null
        throw new SearchTrackAddHttpError(
          typeof detail?.error === 'string' ? detail.error : `HTTP ${response.status}`,
          response.status,
          typeof detail?.code === 'string' ? detail.code : undefined,
        )
      }
      const track = await response.json() as Track
      if (track?.bgmId !== hit.bgmId || !track.status) throw new Error('加番回执不完整')
      return track
    }))
}

export async function fetchTrackChapters(bgmId: number, signal: AbortSignal): Promise<EpisodeDetails> {
  return json<EpisodeDetails>(await fetchApi(`/api/tracks/${bgmId}/chapters`, { signal }, 10_000))
}

type GoodEpisodeSaveResult = { receipt: GoodEpisodeReceipt } | { reason: string; marks?: GoodEpisodeState; uncertain: boolean }

export async function editTrackGoodEpisodes(
  bgmId: number, ownerId: number, batch: GoodEpisodeBatch, timeoutMs = 30_000,
): Promise<GoodEpisodeSaveResult> {
  const offline = (): boolean => navigator.onLine === false
  if (offline()) return { reason: '网络已断开', uncertain: false }
  const url = `/api/tracks/${bgmId}/good-episodes`
  const body = JSON.stringify({ ownerId, batchId: batch.id, edits: batch.edits })
  let status = 0
  const send = (): Promise<GoodEpisodeReceipt> => keepTrackWriteAlive(body, keepalive => readApi(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body, keepalive,
  }, async response => {
    status = response.status
    const receipt = await json<GoodEpisodeReceipt>(response)
    if (!Array.isArray(receipt?.marks?.goodEpisodes) || !receipt.marks.goodEpisodeNotes || !Array.isArray(receipt.rejected)) {
      throw new Error('保存回执不完整')
    }
    return receipt
  }, timeoutMs))
  const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
  const rejected = (): boolean => status >= 400 && status < 500 && status !== 408

  try {
    return { receipt: await send() }
  } catch (error) {
    if (rejected()) return { reason: message(error), uncertain: false }
    let marks: GoodEpisodeState | undefined
    if (!offline()) {
      try {
        const check = await readApi(`${url}?ownerId=${ownerId}&batchId=${batch.id}`, { cache: 'no-store' },
          json<{ marks: GoodEpisodeState; rejected: GoodEpisodeReceipt['rejected'] | null }>, timeoutMs)
        if (Array.isArray(check?.marks?.goodEpisodes) && check.marks.goodEpisodeNotes) {
          if (Array.isArray(check.rejected)) return { receipt: { marks: check.marks, rejected: check.rejected } }
          marks = check.marks
        }
      } catch { /* readApi 已记录失败，后续校验仍等待权威快照 */ }
      // 只有传输层没收到 HTTP 状态时重送一次，同一编号的回执让它无法覆盖更新的修改。
      if (marks && status === 0 && error instanceof RequestTransportError && !offline()) {
        try { return { receipt: await send() } } catch (retryError) {
          return { marks, reason: message(retryError), uncertain: !rejected() }
        }
      }
    }
    return { marks, reason: message(error), uncertain: true }
  }
}

export async function backfillTrack(customBgmId: number, bgmId: number, expectedOwner?: number): Promise<Track> {
  const res = await fetch(`/api/tracks/${customBgmId}/backfill`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bgmId, expectedOwner }),
  })
  return json<Track>(res)
}

export class SharedAnimeConflict extends Error {
  constructor(message: string, readonly existingId: number) { super(message) }
}

const SHARED_ANIME_COVER_UPLOAD_TIMEOUT_MS = 20 * 60_000

function sharedAnimePayload(data: SharedAnimeFields & { expectedOwner: number; revision?: string }, cover?: File | null): RequestInit {
  if (!cover) return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...data, ...(cover === null ? { removeCover: true } : {}) }) }
  const form = new FormData()
  form.append('data', JSON.stringify(data))
  form.append('cover', cover)
  return { body: form }
}

export async function publishTrackAnime(privateId: number, expectedOwner: number, fields: SharedAnimeFields, cover?: File | null): Promise<Track> {
  return readApi(`/api/tracks/${privateId}/publish`, {
    method: 'POST', ...sharedAnimePayload({ ...fields, expectedOwner }, cover),
  }, async response => {
    if (response.ok) return response.json() as Promise<Track>
    const body = await response.json().catch(() => ({})) as { error?: string; existingId?: number }
    if (response.status === 409 && typeof body.existingId === 'number') throw new SharedAnimeConflict(body.error ?? '已有公开条目', body.existingId)
    throw new Error(body.error || `发布失败（HTTP ${response.status}）`)
  }, cover ? SHARED_ANIME_COVER_UPLOAD_TIMEOUT_MS : undefined)
}

export async function fetchSharedAnime(id: number, signal: AbortSignal): Promise<SharedAnime> {
  return json<SharedAnime>(await fetchApi(`/api/catalog/${id}/shared`, { signal }))
}

export async function saveSharedAnime(id: number, expectedOwner: number, revision: string, fields: SharedAnimeFields, cover?: File | null): Promise<SharedAnime> {
  return json<SharedAnime>(await fetchApi(`/api/catalog/${id}/shared`, {
    method: 'PUT', ...sharedAnimePayload({ ...fields, expectedOwner, revision }, cover),
  }, cover ? SHARED_ANIME_COVER_UPLOAD_TIMEOUT_MS : undefined))
}

export async function deleteTrack(bgmId: number): Promise<void> {
  await json<{ ok: boolean }>(await fetchApi(`/api/tracks/${bgmId}`, { method: 'DELETE' }))
}

// ── 备份导入导出 ─────────────────────────────────────────────────────────────
export type BackupExportFormat = 'zip' | 'zip-md' | 'md'

export async function requestBackupExportUrl(format: BackupExportFormat, signal: AbortSignal): Promise<{ url: string; expiresAt: number }> {
  const requestedAt = Date.now()
  const { url, expiresIn } = await json<{ url: string; expiresIn: number }>(
    await fetch('/api/backup/export-ticket', { method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ format }) }),
  )
  return { url, expiresAt: requestedAt + expiresIn * 1000 - 5000 }
}

export interface BackupImportResult {
  orderJudge?: 'none' | 'restored' | 'existing-skipped' | 'foreign-skipped'
  tracks: { added: number; updated: number; skipped: number }
  /** 别人的备份不导点评，此时为 null */
  reviews: { imported: number; skipped: number } | null
  covers: { imported: number; missing: number }
  foreignBackup: boolean
}

export async function importBackup(file: File): Promise<BackupImportResult> {
  const fd = new FormData()
  fd.append('file', file)
  return json<BackupImportResult>(await fetch('/api/backup/import', { method: 'POST', body: fd }))
}

// ── 公开追番大厅 ───────────────────────────────────────────────────────────────
// 公开投影只包含服务端明确允许展示的字段；不要把 Track 当作这里的响应类型，
// 因为这里仍然不包含账号邮箱等身份字段。
export interface PublicTrack {
  bgmId: number
  status: TrackStatus
  episode: number
  totalEpisodes: number | null
  title: string
  titleCn: string
  cover: string
  airDate: string
  score: number
  bgmTags: string[]
  userTags: string[]
  aliases: string[]
  goodEpisodes: number[]
  goodEpisodeTimes?: import('../shared/good-episodes').EpisodeTimes
  goodEpisodeNotes: Record<number, string>
  favorite: number
  bindings: {
    xifan: { id: number; name: string } | null
    girigiri: { id: string; name: string } | null
  }
  review?: PublicReviewText | null
  recommend?: PublicReviewText | null
}

export interface PublicReviewText {
  body: string
  preview: string
  spoiler: 'none' | 'aired' | 'all'
  publishedAt: number | null
}

export interface CommunityUserSummary {
  username: string
  trackCount: number
  review?: number
  recommend?: number
}

export interface CommunityUsersResult {
  data: CommunityUserSummary[]
  hasMore: boolean
}

export interface CommunityProfile {
  user: CommunityUserSummary
  data: PublicTrack[]
}

export async function fetchCommunityUsers(limit = 100): Promise<CommunityUsersResult> {
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 100) : 100
  return json<CommunityUsersResult>(await fetch(`/api/community?limit=${safeLimit}`, { cache: 'no-store' }))
}

export async function fetchCommunityProfile(username: string): Promise<CommunityProfile> {
  return json<CommunityProfile>(await fetch(`/api/community/${encodeURIComponent(username)}`, { cache: 'no-store' }))
}

export type CommunityActionSource = { kind: 'reviews' } | { kind: 'profile'; username: string }

export async function fetchCommunityAnime(bgmId: number, source: CommunityActionSource, signal: AbortSignal): Promise<CalendarItem> {
  const query = new URLSearchParams({ kind: source.kind })
  if (source.kind === 'profile') query.set('username', source.username)
  return json<CalendarItem>(await fetchApi(`/api/community/action/${bgmId}?${query}`, { signal, cache: 'no-store' }, 15_000))
}

export async function saveCommunityPlan(bgmId: number, source: CommunityActionSource, expectedOwner: number, signal: AbortSignal): Promise<Track> {
  return json<Track>(await fetchApi(`/api/tracks/${bgmId}`, { method: 'PUT', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ communitySource: source, expectedOwner }),
  }))
}

// —— 番剧维度的公开点评（「大家聊过的番」）——
export interface CommunityReviewAnime {
  bgmId: number
  title: string
  titleCn: string
  cover: string
  airDate: string
  review: number
  recommend: number
  total: number
  tags: string[]
  excerpt: string
}

export interface AnimeReviewEntry {
  username: string
  body: string
  spoiler: 'none' | 'aired' | 'all'
  /** 作者的海报个人评分（爱心、鉴赏神回和备注综合计算）。没有追番卡时为 null */
  score: number | null
  /** BGM 综合分。跟 score 分开，混一起海报会把它标成「我的评分」 */
  bgmScore: number | null
  tags: string[]
  publishedAt: number | null
}

export interface AnimeReviewsResult {
  anime: { bgmId: number; title: string; titleCn: string; cover: string; airDate: string }
  review: AnimeReviewEntry[]
  recommend: AnimeReviewEntry[]
}

export async function fetchCommunityReviewAnime(): Promise<CommunityReviewAnime[]> {
  const { data } = await json<{ data: CommunityReviewAnime[] }>(
    await fetch('/api/community/reviews', { cache: 'no-store' }),
  )
  return data
}

export async function fetchAnimeReviews(bgmId: number): Promise<AnimeReviewsResult> {
  return json<AnimeReviewsResult>(await fetch(`/api/community/reviews/${bgmId}`, { cache: 'no-store' }))
}

/** 本地图片上传封面（PNG/JPEG/WebP/GIF，≤4MB，见 server/tracks.ts 的校验）。 */
export async function uploadTrackCover(bgmId: number, file: File): Promise<Track> {
  const form = new FormData()
  form.set('file', file)
  const res = await fetch(`/api/tracks/${bgmId}/cover`, { method: 'POST', body: form })
  return json<Track>(res)
}

export interface BgmImportStatus {
  state: 'running' | 'done' | 'error'
  total: number
  processed: number
  added: number
  updated: number
  failed: number
  error: string | null
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms))

/** 启动后台导入并每秒读取进度；终态（含业务错误）原样返回给弹窗。 */
export async function importTracksFromBgm(
  bgmUserId: string,
  onProgress: (status: BgmImportStatus) => void,
): Promise<BgmImportStatus> {
  let status = await json<BgmImportStatus>(await fetch('/api/tracks/import/bgm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bgmUserId }),
  }))
  onProgress(status)

  let statusFailures = 0
  while (status.state === 'running') {
    await wait(1000)
    try {
      status = await json<BgmImportStatus>(await fetch('/api/tracks/import/bgm/status'))
      statusFailures = 0
      onProgress(status)
    } catch (error) {
      // 这里只是读取本站任务状态，不会重复请求 BGM；短暂断线时保留原进度继续轮询。
      statusFailures++
      if (statusFailures >= 5) throw error
    }
  }
  return status
}

export interface RewardSummary {
  enabled: boolean
  lotteryEnabled: boolean
  points: number
  tickets: number
  priorityUntil: number | null
  inviteCode: string | null
}

export type RewardShopItem = 'ticket_1' | 'ticket_5' | 'priority_7d' | 'priority_30d'

export async function fetchRewardSummary(): Promise<RewardSummary> {
  return json<RewardSummary>(await fetch('/api/rewards/me', { cache: 'no-store' }))
}

export async function redeemReward(
  requestId: string,
  item: RewardShopItem,
): Promise<Record<string, unknown>> {
  return json<Record<string, unknown>>(await fetch('/api/rewards/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, item }),
  }))
}

export async function drawReward(requestId: string): Promise<Record<string, unknown>> {
  return json<Record<string, unknown>>(await fetch('/api/rewards/draw', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId }),
  }))
}

export function newRewardRequestId(): string {
  return crypto.randomUUID()
}

// ── 稀饭在线观看：定位 / 绑定 ───────────────────────────────────────────────────
// bgmId 和稀饭 animeId 是两套 id，唯一联系是标题。首次「继续看」拿追番标题去稀饭周表（免验证码）比中文名
// 匹配出候选，用户点一个确认（建绑定）→ 落库，之后直接命中。详见 server/xifan/locate.ts。
export interface XifanCandidate {
  xifanId: number
  xifanName: string
  day: number
  remarks: string // 如 "03|周一21:30"，更新到第几集
  score: number
  epOffset?: number
}
export interface XifanBinding {
  xifanId: number
  xifanName: string
  epOffset?: number
  episodes?: number | null
}

export interface XifanSearchHit {
  xifanId: number
  xifanName: string
  cover: string
  episode: string
  year: string
  area: string
}

export type XifanSearchResponse =
  | { needsCaptcha: true }
  | { needsCaptcha: false; data: XifanSearchHit[] }

export interface XifanAuthStatus {
  loggedIn: boolean
}

export const XIFAN_AUTH_EVENT_KEY = 'mapletools-xifan-auth-changed'
export const XIFAN_CAPTCHA_EVENT_KEY = 'mapletools-xifan-captcha-changed'

function signalXifanEvent(key: string): void {
  try { localStorage.setItem(key, `${Date.now()}:${Math.random()}`) } catch { /* 隐私模式禁用存储时仅失去跨标签通知 */ }
}

export function signalXifanAuthChanged(): void {
  signalXifanEvent(XIFAN_AUTH_EVENT_KEY)
}

export async function fetchXifanAuthStatus(): Promise<XifanAuthStatus> {
  return json<XifanAuthStatus>(await fetch('/api/xifan/auth/status'))
}

export async function loginXifanAccount(
  username: string,
  password: string,
  verify: string,
): Promise<void> {
  const result = await json<{ success: boolean; message: string }>(await fetch('/api/xifan/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, verify }),
  }))
  if (!result.success) throw new Error(result.message)
  signalXifanAuthChanged()
}

export async function logoutXifanAccount(): Promise<void> {
  await json<XifanAuthStatus>(await fetch('/api/xifan/auth/logout', { method: 'POST' }))
  signalXifanAuthChanged()
}

/** 追番页加载时一次拿齐当前用户的绑定 —— 绑过的「继续看」直接渲染成链接，无需再定位。 */
export async function fetchXifanBindings(signal?: AbortSignal): Promise<Record<number, XifanBinding>> {
  const res = await fetchApi('/api/xifan/bindings', { signal })
  return (await json<{ data: Record<number, XifanBinding> }>(res)).data
}

export async function locateXifan(
  bgmId: number,
  titles: string[],
  rebind = false,
  signal?: AbortSignal,
): Promise<{ bound?: XifanCandidate; candidates: XifanCandidate[] }> {
  return json(
    await fetchApi('/api/xifan/locate', {
      signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bgmId, titles, rebind }),
    })
  )
}

export async function bindXifan(bgmId: number, xifanId: number, xifanName: string, epOffset: number): Promise<void> {
  await json<{ ok: boolean }>(await fetch('/api/xifan/bind', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bgmId, xifanId, xifanName, epOffset }),
  }))
}

/** 搜索非周历资源。没有通过验证码时只回 needsCaptcha，不把站点验证码页当成空结果。 */
export async function searchXifan(keyword: string, signal?: AbortSignal): Promise<XifanSearchResponse> {
  return json<XifanSearchResponse>(await fetchApi('/api/xifan/search', {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword }),
  }))
}

export async function fetchXifanCaptcha(): Promise<{ imageB64: string; mime: string }> {
  // 稀饭每次取图都会替换服务端会话里的验证码；先通知其他标签作废旧图，避免网络较慢时
  // 两张图都短暂显示为“可提交”。当前标签不会收到自己的 storage 事件。
  signalXifanEvent(XIFAN_CAPTCHA_EVENT_KEY)
  return json<{ imageB64: string; mime: string }>(await fetchApi('/api/xifan/captcha'))
}

export async function verifyXifanCaptcha(code: string): Promise<{ success: boolean }> {
  return json<{ success: boolean }>(await fetchApi('/api/xifan/captcha/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  }))
}

/** 播放页地址 —— bgmId 让裸 HTML 播放器能分别读取两站绑定并保持跨源切换。 */
export function playPageUrl(xifanId: number, ep: number, bgmId?: number): string {
  const query = new URLSearchParams({ src: 'xifan', id: String(xifanId), ep: String(ep) })
  if (bgmId != null) query.set('bgmId', String(bgmId))
  return `/api/player/page?${query.toString()}`
}

/**
 * 稀饭源站的在线观看页 —— 先由服务端按线路策略挑快源，再跳到稀饭站内看。
 * 仍返回同源地址，保证用户点击时先打开标签页，后台解析完成后再 302 到源站，避免
 * 异步定位吃掉浏览器的弹窗手势。
 */
export function xifanSourcePageUrl(xifanId: number, ep: number): string {
  const query = new URLSearchParams({ animeId: String(xifanId), ep: String(ep) })
  return `/api/xifan/source-page?${query.toString()}`
}

// ── Girigiri 在线观看：与稀饭分开保存绑定，不能把两个站点的编号互相推断 ────────
export interface GirigiriCandidate {
  girigiriId: string
  girigiriName: string
  day: number
  remarks: string
  score: number
  epOffset?: number
}

export interface GirigiriBinding {
  girigiriId: string
  girigiriName: string
  epOffset?: number
  episodes?: number | null
}

export interface GirigiriSearchHit {
  girigiriId: string
  girigiriName: string
  cover: string
  episode: string
  year: string
  area: string
}

export type GirigiriSearchResponse =
  | { needsCaptcha: true }
  | { needsCaptcha: false; data: GirigiriSearchHit[] }

export async function fetchGirigiriBindings(signal?: AbortSignal): Promise<Record<number, GirigiriBinding>> {
  const res = await fetchApi('/api/girigiri/bindings', { signal })
  return (await json<{ data: Record<number, GirigiriBinding> }>(res)).data
}

export async function locateGirigiri(
  bgmId: number,
  titles: string[],
  rebind = false,
  signal?: AbortSignal,
): Promise<{ bound?: GirigiriCandidate; candidates: GirigiriCandidate[] }> {
  return json(await fetchApi('/api/girigiri/locate', {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bgmId, titles, rebind }),
  }))
}

export async function bindGirigiri(bgmId: number, girigiriId: string, girigiriName: string, epOffset: number): Promise<void> {
  await json<{ ok: boolean }>(await fetch('/api/girigiri/bind', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bgmId, girigiriId, girigiriName, epOffset }),
  }))
}

export async function searchGirigiri(keyword: string, signal?: AbortSignal): Promise<GirigiriSearchResponse> {
  return json<GirigiriSearchResponse>(await fetchApi('/api/girigiri/search', {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword }),
  }))
}

export async function fetchGirigiriCaptcha(): Promise<{ imageB64: string; mime: string }> {
  return json<{ imageB64: string; mime: string }>(await fetchApi('/api/girigiri/captcha'))
}

export async function verifyGirigiriCaptcha(code: string): Promise<{ success: boolean }> {
  return json<{ success: boolean }>(await fetchApi('/api/girigiri/captcha/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  }))
}

export function girigiriPlayPageUrl(girigiriId: string, ep: number, bgmId?: number): string {
  const query = new URLSearchParams({ src: 'girigiri', id: girigiriId, ep: String(ep) })
  if (bgmId != null) query.set('bgmId', String(bgmId))
  return `/api/player/page?${query.toString()}`
}

/**
 * Girigiri 源站的在线观看页 —— 先由服务端确定默认线路，再跳到 girigirilove 站内看。
 * 同样走同源重定向地址，保留点击手势；服务端失败时会回落线路 1。
 */
export function girigiriSourcePageUrl(girigiriId: string, ep: number): string {
  const query = new URLSearchParams({ animeId: girigiriId, ep: String(ep) })
  return `/api/girigiri/source-page?${query.toString()}`
}

// ── 加番搜索（打本地 BGM 动漫索引，见 server/bgm/anime-index.ts）───────────────
export interface AnimeHit {
  bgmId: number
  name: string // 日文原名
  nameCn: string // 中文译名
  date: string // 放送日期
  score: number
  cover?: string
  /** 只在 BGM 在线候选上存在；加番成功后由服务端验签，客户端不能自行构造共享数据。 */
  searchAdditionToken?: string
}

export interface SearchResult {
  ready: boolean // false = 服务器还没生成索引（没跑同步脚本）
  data: AnimeHit[]
  total?: number // 索引收录条数
  builtAt?: number // 索引生成时间（ms）—— 太久没更新说明每周的同步挂了，前端会提示
  /** local = 离线索引；learned = 已成功加过的共享补充；online = BGM 在线结果 */
  source?: 'local' | 'learned' | 'online'
  /** 用户主动在线搜索没成的具体原因（限流 / 超时 / 冷却中），如实显示，不糊成「网络错误」 */
  onlineError?: string
}

export type AnimeSearchMode = 'local' | 'online'

// 搜索动漫加追番；在线模式只在用户明确点击时启用。
export async function searchAnime(q: string, mode: AnimeSearchMode = 'local', signal?: AbortSignal): Promise<SearchResult> {
  const suffix = mode === 'online' ? '&mode=online' : ''
  const res = await fetchApi(`/api/search?q=${encodeURIComponent(q)}${suffix}`, { signal }, mode === 'local' ? 12_000 : 30_000)
  return json<SearchResult>(res)
}

// 慢请求报告等待/结束，所有完成的搜索报告 DOM 提交，才能比较手机和 PC 的快慢样本。
export function reportSlowSearch(q: string, mode: AnimeSearchMode, outcome: 'pending' | 'ok' | 'fail' | 'committed', ms: number,
  detail?: { startedAt: number; inputWaitMs: number; readyMs: number; sortMs: number; count: number },
): void {
  try {
    const body = JSON.stringify({ q: q.slice(0, 40), mode, outcome, ms, ...detail })
    if (navigator.sendBeacon) navigator.sendBeacon('/api/search-log', new Blob([body], { type: 'application/json' }))
    else void fetch('/api/search-log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {})
  } catch { /* ignore */ }
}

// 用户明确点击在线入口时调用；保留独立名称，避免把两条请求语义混在调用点。
export function searchAnimeOnline(q: string, signal?: AbortSignal): Promise<SearchResult> {
  return searchAnime(q, 'online', signal)
}

// ── 在线源统一适配器 ──────────────────────────────────────────────────────────
// 稀饭 / Girigiri（以后还有嗷呜 / B站）对追番页只暴露这一个形状：定位 / 绑定 / 搜索 /
// 验证码 / 两种观看地址。上面每个站的原始函数保持不动，这里只做「转调 + id 归一成 string」
// —— 稀饭 id 是数字、Girigiri 是字符串，统一成 string，收口到各自 API 时再转回去。
export type SourceId = 'xifan' | 'girigiri'
/** 「在线看」= 走我们的播放页；「去源站」= 新标签直接跳源站站内页。 */
export type WatchMode = 'online' | 'source'

export interface SourceCandidate {
  id: string
  name: string
  day: number
  remarks: string
  score: number
  epOffset?: number
}
export interface SourceBinding {
  id: string
  name: string
  // 这部番在源站条目里排在第几集之后（合集里的续篇才非 0）
  epOffset: number
  episodes: number | null
}
export interface SourceSearchHit {
  id: string
  name: string
  cover: string
  episode: string
  year: string
  area: string
}
export type SourceSearchResult = { needsCaptcha: true } | { needsCaptcha: false; data: SourceSearchHit[] }

export interface OnlineSource {
  id: SourceId
  label: string
  /** 仅稀饭：跨标签验证码作废用的 storage key（Girigiri 没有这套会话联动）。 */
  captchaEventKey?: string
  fetchBindings(signal?: AbortSignal): Promise<Record<number, SourceBinding>>
  locate(bgmId: number, titles: string[], rebind?: boolean, signal?: AbortSignal): Promise<{ bound?: SourceCandidate; candidates: SourceCandidate[] }>
  bind(bgmId: number, id: string, name: string, epOffset: number): Promise<void>
  search(keyword: string, signal?: AbortSignal): Promise<SourceSearchResult>
  fetchCaptcha(): Promise<{ imageB64: string; mime: string }>
  verifyCaptcha(code: string): Promise<{ success: boolean }>
  playPageUrl(id: string, ep: number, bgmId: number): string
  sourcePageUrl(id: string, ep: number): string
}

const XIFAN_SOURCE: OnlineSource = {
  id: 'xifan',
  label: '稀饭',
  captchaEventKey: XIFAN_CAPTCHA_EVENT_KEY,
  fetchBindings: async (signal) => {
    const raw = await fetchXifanBindings(signal)
    const out: Record<number, SourceBinding> = {}
    for (const [bgmId, b] of Object.entries(raw)) out[Number(bgmId)] = { id: String(b.xifanId), name: b.xifanName, epOffset: b.epOffset ?? 0, episodes: b.episodes ?? null }
    return out
  },
  locate: async (bgmId, titles, rebind, signal) => {
    const toCand = (c: XifanCandidate): SourceCandidate => ({ id: String(c.xifanId), name: c.xifanName, day: c.day, remarks: c.remarks, score: c.score, epOffset: c.epOffset })
    const r = await locateXifan(bgmId, titles, rebind, signal)
    return { bound: r.bound ? toCand(r.bound) : undefined, candidates: r.candidates.map(toCand) }
  },
  bind: (bgmId, id, name, epOffset) => bindXifan(bgmId, Number(id), name, epOffset),
  search: async (keyword, signal) => {
    const r = await searchXifan(keyword, signal)
    if (r.needsCaptcha) return r
    return { needsCaptcha: false, data: r.data.map((h) => ({ id: String(h.xifanId), name: h.xifanName, cover: h.cover, episode: h.episode, year: h.year, area: h.area })) }
  },
  fetchCaptcha: fetchXifanCaptcha,
  verifyCaptcha: verifyXifanCaptcha,
  playPageUrl: (id, ep, bgmId) => playPageUrl(Number(id), ep, bgmId),
  sourcePageUrl: (id, ep) => xifanSourcePageUrl(Number(id), ep),
}

const GIRIGIRI_SOURCE: OnlineSource = {
  id: 'girigiri',
  label: 'Girigiri',
  fetchBindings: async (signal) => {
    const raw = await fetchGirigiriBindings(signal)
    const out: Record<number, SourceBinding> = {}
    for (const [bgmId, b] of Object.entries(raw)) out[Number(bgmId)] = { id: b.girigiriId, name: b.girigiriName, epOffset: b.epOffset ?? 0, episodes: b.episodes ?? null }
    return out
  },
  locate: async (bgmId, titles, rebind, signal) => {
    const toCand = (c: GirigiriCandidate): SourceCandidate => ({ id: c.girigiriId, name: c.girigiriName, day: c.day, remarks: c.remarks, score: c.score, epOffset: c.epOffset })
    const r = await locateGirigiri(bgmId, titles, rebind, signal)
    return { bound: r.bound ? toCand(r.bound) : undefined, candidates: r.candidates.map(toCand) }
  },
  bind: (bgmId, id, name, epOffset) => bindGirigiri(bgmId, id, name, epOffset),
  search: async (keyword, signal) => {
    const r = await searchGirigiri(keyword, signal)
    if (r.needsCaptcha) return r
    return { needsCaptcha: false, data: r.data.map((h) => ({ id: h.girigiriId, name: h.girigiriName, cover: h.cover, episode: h.episode, year: h.year, area: h.area })) }
  },
  fetchCaptcha: fetchGirigiriCaptcha,
  verifyCaptcha: verifyGirigiriCaptcha,
  playPageUrl: (id, ep, bgmId) => girigiriPlayPageUrl(id, ep, bgmId),
  sourcePageUrl: (id, ep) => girigiriSourcePageUrl(id, ep),
}

/** 追番卡片「继续看」菜单里列出的源，顺序即展示顺序。 */
export const SOURCES: OnlineSource[] = [XIFAN_SOURCE, GIRIGIRI_SOURCE]
export const sourceById = (id: SourceId): OnlineSource => SOURCES.find((s) => s.id === id) ?? XIFAN_SOURCE
