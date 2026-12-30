import { coverChange } from './cover-journal'
import { validCover } from './bgm/cover-validation'
import { tally } from './operation-history'
import { pendingMetadata, recordFailure, recordFollowup } from './backfill-diagnostics'
import { detailFields, type MetadataGap, type MetadataRepair, type BackfillStage, type DetailField } from '../shared/operations'
import { trackCatalog, type TrackCatalog } from './bgm/catalog'
import { withCoverFileLock } from './cover-file-lock'
import { isProtectedAnime, protectedWork } from './bgm/anime-index'
// 追番 API —— 用户数据,必须登录。
//
// **写入一律是字段级 patch,绝不整条替换**:body 里没给的字段保持原样,沉默 ≠ 置空。
// 这样桌面端推富记录过来时,网页端只写自己拥有的那几个字段,对方的鉴赏神回 / 绑定之类不会被抹掉。
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { stream } from 'hono/streaming'
import type { Context } from 'hono'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { isRecentAir } from '../shared/anime-age'
import { COVER_IMAGE_MAX_BYTES, COVER_IMAGE_TYPES } from '../shared/cover-image'
import { isCatalogAnimeId, isPrivateAnimeId, isSharedAnimeId, sharedAnimeIdFor, type SharedAnimeFields } from '../shared/shared-anime'
import { validEpisodeTime, type EpisodeTimes, applyGoodEpisodeEdit, goodEpisodeLimit, GOOD_EPISODE_RECEIPT_TTL_MS, isGoodEpisodeBatchId, parseGoodEpisodeBatch, parseGoodEpisodeEdit, type GoodEpisodeReceipt, type GoodEpisodeState } from '../shared/good-episodes'
import { chapterIndex, episodeDetailsOf, epsOf, isRestrictedIndexedAnime } from './bgm/anime-index'
import { canSeeRestrictedCatalog } from './admin'
import type { EpisodeLayout } from '../shared/episode-layout'
import { getCalendarMetadata, type CalendarMetadata } from './bgm/calendar'
import {
  BGM_COLLECTION_PAGE_SIZE,
  BgmCollectionError,
  fetchBgmCollectionPage,
  normalizeBgmCollectionAnime,
  pacedRequest,
  type BgmCollectionAnime,
} from './bgm/collections'
import { fetchSubjectDetail, type SubjectDetail } from './bgm/detail'
import { noteMetadataRateLimit, scheduleBgmMetadataRequest } from './bgm/cover-proxy'
import { getDerivedCoverThumb, wantsOriginalCover } from './bgm/cover-webp'
import {
  enrichSearchAddition,
  saveSearchAddition,
  verifySearchAdditionToken,
} from './bgm/search-additions'
import { db } from './db'
import { coversDir } from './data-dir'
import { getSession } from './auth'
import { publicAnimeForAction } from './community'
import { parsePlaybackBindings } from '../shared/playback-binding'
import { playbackBindingsForUser, playbackSyncRevision, writePlaybackBindings } from './playback-bindings'
import { DESKTOP_BATCH_MAX_BYTES, DESKTOP_IMAGE_MAX_BYTES, DESKTOP_IMAGE_NAME, desktopKey } from '../shared/desktop-library'
import { checkDesktopReceipt, desktopLibraryEnabled, parsePrivateLibrary, readDesktopImage, readDesktopLibrary, saveDesktopLibrary, writeDesktopImage } from './desktop-library'
import { findSharedAnime, publishSharedAnime, readSharedAnimeSubmission, sharedAnimeBodyLimit, sharedAnimeCoverUrl, sharedAnimeData, sharedAnimeForTrack, SharedAnimeError } from './shared-anime'

const tracks = new Hono()

// `considering`（观望）跟 `plan`（想看）是两件事：前者「候补，看看再说」，后者「已决定追」。
const STATUSES = ['watching', 'plan', 'considering', 'done'] as const
type Status = (typeof STATUSES)[number]

const USER_TAG_MAX_LEN = 20
const USER_TAG_MAX_COUNT = 12
const MAX_TRACKS = 5000 // 单次同步 / 导入的条数上限（正常用户几百条封顶）
const MAX_EXTRA_BYTES = 16 * 1024 // 单条 extra 的空间上限

interface TrackRow {
  user_id: number
  id: number
  bgm_id: number
  status: string
  episode: number
  total_episodes: number | null
  title: string
  title_cn: string
  cover: string
  air_weekday: number
  air_date: string
  score: number
  bgm_tags: string
  user_tags: string
  aliases: string
  extra: string
  observe_count: number
  updated_at: number
  created_at: number
  cover_mime: string
  cover_revision: string
}

// 本地上传封面：文件按 `<uid>_<bgmId>` 落 coversDir，不带扩展名 —— 负数 bgmId 也可用，实际类型看 cover_mime 那一列。
const coverFilePath = (uid: number, bgmId: number): string => join(coversDir, `${uid}_${bgmId}`)
// DB 的 cover 列存这个哨兵路径时，才代表「图在 coversDir 里」（另一半凭据是 cover_mime 非空）。
// app 拉取时会原样拿到它、上传时又原样推回来 —— 同步那边要靠它把「推回自己的路径」和
// 「用网图顶替掉本地图」区分开，所以抽成函数，别再各处手写这个字符串。
const coverSentinel = (bgmId: number): string => `/api/tracks/${bgmId}/cover-file`
const COVER_UPLOAD_MIME = new Set<string>(COVER_IMAGE_TYPES)

/** 观望次数取值：先认正式字段，再认老同步数据留在 extra 里的那份（app 曾经只写那儿）。 */
function asObserve(value: unknown, extra: unknown): number {
  const direct = Number(value)
  if (Number.isInteger(direct) && direct >= 0) return direct
  const legacy = Number((extra as Record<string, unknown> | undefined)?.observeCount)
  return Number.isInteger(legacy) && legacy >= 0 ? legacy : 0
}
const hasLegacyObserve = (extra: unknown): boolean =>
  !!extra && typeof extra === 'object' && 'observeCount' in (extra as Record<string, unknown>)

/** 鉴赏神回集号归一：去掉 ≤0 / 非整数，去重升序。与 app 端 animeTrackStore 同一套规则。 */
function normalizeGoodEpisodes(input: unknown): number[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<number>()
  for (const v of input) {
    const n = Number(v)
    if (!Number.isFinite(n)) continue
    const i = Math.floor(n)
    if (i <= 0) continue
    seen.add(i)
  }
  return [...seen].sort((a, b) => a - b)
}

const FAVORITE_MAX = 6

/** 最爱值归一：夹到 0-6 的整数，跟桌面端 animeTrackStore.FAVORITE_MAX 同一套规则。 */
function normalizeFavorite(input: unknown): number {
  const n = Number(input)
  if (!Number.isFinite(n)) return 0
  const i = Math.floor(n)
  if (i <= 0) return 0
  return Math.min(i, FAVORITE_MAX)
}

/** 备注只保留「集号仍在 eps 里 + 值非空」的项，取消标记的集其备注自动作废。 */
function normalizeGoodEpisodeNotes(input: unknown, eps: number[]): Record<number, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const allowed = new Set(eps)
  const out: Record<number, string> = {}
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const ep = Number(k)
    if (!Number.isInteger(ep) || !allowed.has(ep)) continue
    if (typeof v !== 'string') continue
    const trimmed = v.trim()
    if (trimmed) out[ep] = trimmed
  }
  return out
}

function readTimes(raw: unknown, episodes: number[]): EpisodeTimes | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const result: EpisodeTimes = {}
  for (const n of episodes) {
    const list = (raw as Record<number, unknown>)[n]
    if (!Array.isArray(list)) continue
    const valid = list.filter(validEpisodeTime)
    if (valid.length) result[n] = valid
  }
  return Object.keys(result).length ? result : undefined
}

function readGoodEpisodes(extra: Record<string, unknown>): GoodEpisodeState {
  const goodEpisodes = normalizeGoodEpisodes(extra.goodEpisodes)
  return { goodEpisodes, goodEpisodeTimes: readTimes(extra.goodEpisodeTimes, goodEpisodes), goodEpisodeNotes: normalizeGoodEpisodeNotes(extra.goodEpisodeNotes, goodEpisodes) }
}

const parseList = (s: string): string[] => {
  try {
    const v = JSON.parse(s)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function parseExtra(s: string): Record<string, unknown> {
  try {
    const value = JSON.parse(s || '{}') as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function subjectTypeOf(extra: Record<string, unknown>): 'anime' | 'manga' | 'novel' | 'other' {
  return ['anime', 'manga', 'novel', 'other'].includes(String(extra.subjectType))
    ? extra.subjectType as 'anime' | 'manga' | 'novel' | 'other'
    : 'anime'
}

function localTrack(id: number, chapters = chapterIndex()) {
  return id > 0 && chapters ? trackCatalog([id], chapters.index).get(id) ?? null : null
}

type NewTrack = Omit<TrackRow, 'id' | 'created_at' | 'cover_mime' | 'cover_revision'>

function insertAnime(row: NewTrack, local: TrackCatalog | null) {
  if (row.bgm_id > 0 && !isProtectedAnime(row.bgm_id) && !local?.adult) {
    // 只保存基础值，管理员撤销覆盖后也能恢复；旧行没有来源标志，不据此猜测个人改名
    const extra = parseExtra(row.extra)
    row.extra = JSON.stringify({ ...extra, catalogTitle: true, catalogCover: true })
    if (local) {
      row.title = local.name || row.title
      row.title_cn = local.name_cn ?? row.title_cn
      row.air_date = local.date || row.air_date
      row.air_weekday ||= weekdayFromDate(row.air_date)
      row.score = local.score ?? row.score
      row.bgm_tags = local.tags ?? row.bgm_tags
      row.aliases = local.aliases ?? row.aliases
      row.cover = local.defaultCover || (row.cover.startsWith('/api/catalog/') ? '' : row.cover)
      if (extra.episodeTotalMode !== 'manual' && !isRecentAir(row.air_date)) {
        const layout = chapterIndex()?.layouts.get(row.bgm_id)
        row.total_episodes = layout ? layout.main + layout.specials.length : local.eps || row.total_episodes
      }
    }
  }
  insertStmt.run(row)
}

function toJson(r: TrackRow, chapters = chapterIndex(), includeCoverRevision = true, local: TrackCatalog | null | undefined = includeCoverRevision ? localTrack(r.bgm_id, chapters) : undefined): Record<string, unknown> & { bgmId: number; status: string; subjectType: string; airWeekday: number; airDate: string } {
  const extra = parseExtra(r.extra)
  const subjectType = subjectTypeOf(extra)
  const ranking = subjectType === 'anime' ? local : undefined
  const restricted = subjectType === 'anime' && (ranking ? !!ranking.adult : local !== null && isRestrictedIndexedAnime(r.bgm_id, chapters?.index))
  const info = restricted ? undefined : ranking
  if (info) {
    const followTitle = extra.catalogTitle === true
    const followCover = !r.cover_mime && (extra.catalogCover === true || (extra.catalogCover !== false &&
      (!r.cover || r.cover.startsWith(`/api/catalog/${r.bgm_id}/cover-file?`))))
    r = {
      ...r,
      title: followTitle || (extra.catalogTitle !== false && !r.title) ? info.name || r.title : r.title,
      title_cn: followTitle || (extra.catalogTitle !== false && !r.title_cn && r.title === info.name) ? info.override?.name_cn ?? info.name_cn ?? r.title_cn : r.title_cn,
      cover: followCover ? info.cover || (r.cover.startsWith('/api/catalog/') ? '' : r.cover) : r.cover,
      bgm_tags: info.override?.tags ?? (info.tags && info.tags !== '[]' ? info.tags : r.bgm_tags),
      aliases: info.aliases && info.aliases !== '[]' ? info.aliases : r.aliases,
      air_weekday: r.air_weekday || weekdayFromDate(info.date),
    }
  }
  const airDate = ranking?.date && ranking.date.startsWith(r.air_date) ? ranking.date : r.air_date
  const layout = chapters?.layouts.get(r.bgm_id)
  const shared = findSharedAnime(r.bgm_id)
  return {
    bgmId: r.bgm_id,
    status: r.status,
    episode: r.episode,
    // NULL → null(= 连载中)。**别在这里悄悄折成 0** —— 那会把「不知道总共几集」变成「总共 0 集」。
    totalEpisodes: r.total_episodes,
    ...(restricted ? { downloadBlocked: true } : {}),
    ...(subjectType === 'anime' && layout && r.total_episodes === layout.main + layout.specials.length
      && (!restricted || canSeeRestrictedCatalog(r.user_id))
      ? { episodeLayout: layout, ...(extra.episodeTotalMode === 'manual' ? { episodeTotalManual: true } : {}) } : {}),
    title: shared ? (shared.name || shared.name_cn) : r.title,
    titleCn: shared?.name_cn ?? r.title_cn,
    cover: r.cover,
    ...(includeCoverRevision ? { coverRevision: r.cover_revision } : {}),
    ...(shared ? { publicCover: sharedAnimeCoverUrl(r.bgm_id) } : {}),
    airWeekday: r.air_weekday,
    airDate: shared?.date || airDate,
    score: ranking?.score ?? r.score,
    ...(includeCoverRevision ? { votes: ranking?.votes ?? 0 } : {}),
    bgmTags: parseList(shared?.tags ?? r.bgm_tags),
    userTags: parseList(r.user_tags),
    aliases: parseList(shared?.aliases ?? r.aliases),
    observeCount: r.observe_count,
    // 网页版当前只展示动画，但全量同步必须保留漫画 / 小说。普通列表带上类别让前端过滤，
    // 不能在服务端 SELECT 时丢掉，否则桌面端下一次整包拉取会误删隐藏类别。
    subjectType,
    // 鉴赏神回本是桌面端专属字段（存在 extra 里）；网页版现在也能读写这两个 key，
    // 其余 extra 字段仍然原样透传、不认识、不改写。
    ...readGoodEpisodes(extra),
    // 最爱值同样是桌面端专属字段（存在 extra 里），网页版现在也能读写它。
    favorite: normalizeFavorite(extra.favorite),
    updatedAt: r.updated_at,
    createdAt: r.created_at || r.updated_at,
  }
}

function toSyncJson(r: TrackRow, chapters: ReturnType<typeof chapterIndex>): Record<string, unknown> {
  const extra = parseExtra(r.extra)
  // v0.16.0 只认识三态。appStatus 由当前状态生成，避免网页把观望改成想看后，旧镜像又把它认成观望。
  const wireExtra = {
    ...extra,
    appStatus: r.status === 'done' ? 'completed' : r.status,
    observeCount: r.observe_count,
  }
  return {
    ...toJson(r, chapters, false),
    status: r.status === 'considering' ? 'plan' : r.status,
    extra: wireExtra,
  }
}

// id 是插入顺序（自增，UPDATE 不会挪它）。网页列表按它倒序就是「最新加入在前」；编辑进度、
// 标签或状态只会 bump updated_at，绝不能借此把旧番顶回最前。同步快照仍保留原有插入顺序，
// 桌面端会依据 extra.appOrder 还原自己的列表次序。
const listByInsertStmt = db.prepare('SELECT * FROM tracks WHERE user_id = ? ORDER BY id ASC')
const listNewestFirstStmt = db.prepare('SELECT * FROM tracks WHERE user_id = ? ORDER BY id DESC')
const oneStmt = db.prepare('SELECT * FROM tracks WHERE user_id = ? AND bgm_id = ?')
export function ownsAnimeTrack(uid: number, bgmId: number): boolean {
  const row = oneStmt.get(uid, bgmId) as TrackRow | undefined
  return !!row && subjectTypeOf(parseExtra(row.extra)) === 'anime'
}
export function currentWatchEpisode(uid: number, bgmId: number): number {
  const row = oneStmt.get(uid, bgmId) as TrackRow | undefined
  if (!row) return 1
  const extra = parseExtra(row.extra)
  if (subjectTypeOf(extra) !== 'anime') return 1
  return Math.max(1, row.total_episodes == null ? row.episode : Math.min(row.total_episodes, row.episode))
}
const adoptEpisodeTotal = db.prepare('UPDATE tracks SET total_episodes = ?, extra = ? WHERE user_id = ? AND bgm_id = ?')

// 老手帐只存了正篇数，没有来源标记。只接管与归档正篇数或完整数相符的老番；
// 此后手填（包括清空）优先，周更也不收缩既有进度。校正与读取在同一事务，不动观看状态或时间
function withChapterTotal(uid: number, row: TrackRow, layout: EpisodeLayout | undefined): TrackRow {
  if (!layout || row.total_episodes == null || isRecentAir(row.air_date)) return row
  const total = layout.main + layout.specials.length
  if (row.episode > total || row.total_episodes > total) return row
  const extra = parseExtra(row.extra)
  if (subjectTypeOf(extra) !== 'anime' || extra.episodeTotalMode === 'manual') return row
  const fromBgm = extra.episodeTotalMode === 'bgm'
  if (fromBgm && row.total_episodes === total) return row
  if (!fromBgm && row.total_episodes !== layout.main && row.total_episodes !== total) return row
  const tagged = fromBgm ? row.extra : JSON.stringify({ ...extra, episodeTotalMode: 'bgm' })
  const encoded = tagged.length <= MAX_EXTRA_BYTES ? tagged : row.extra
  if (row.total_episodes === total && row.extra === encoded) return row
  adoptEpisodeTotal.run(total, encoded, uid, row.bgm_id)
  return { ...row, total_episodes: total, extra: encoded }
}

function alignTrackRows(uid: number, rows: TrackRow[], chapters: ReturnType<typeof chapterIndex>): TrackRow[] {
  let changed = false
  const aligned = rows.map(row => {
    const next = withChapterTotal(uid, row, chapters?.layouts.get(row.bgm_id))
    if (next.total_episodes !== row.total_episodes) changed = true
    return next
  })
  // 总数也是桌面上传字段。真正从 25 变到 26 才让旧整包重新确认；只补分类不制造同步冲突
  if (changed) bumpRev(uid)
  return aligned
}
const updateExtraStmt = db.prepare('UPDATE tracks SET extra = ?, updated_at = ? WHERE user_id = ? AND bgm_id = ?')
const delStmt = db.prepare('DELETE FROM tracks WHERE user_id = ? AND bgm_id = ?')
const insertStmt = db.prepare(`
  INSERT INTO tracks (user_id, bgm_id, status, episode, total_episodes, title, title_cn, cover,
                      air_weekday, air_date, score, bgm_tags, user_tags, aliases, extra,
                      observe_count, updated_at, created_at)
  VALUES (@user_id, @bgm_id, @status, @episode, @total_episodes, @title, @title_cn, @cover,
          @air_weekday, @air_date, @score, @bgm_tags, @user_tags, @aliases, @extra,
          @observe_count, @updated_at, @updated_at)
`)
const importUpdateStmt = db.prepare(`
  UPDATE tracks
  SET status = @status,
      episode = @episode,
      total_episodes = @total_episodes,
      title = @title,
      title_cn = @title_cn,
      cover = @cover,
      cover_mime = @cover_mime,
      air_weekday = @air_weekday,
      air_date = @air_date,
      score = @score,
      updated_at = @updated_at
  WHERE user_id = @user_id AND bgm_id = @bgm_id
`)

async function withCoverFileLocks<T>(uid: number, bgmIds: number[], run: () => Promise<T>): Promise<T> {
  const ids = [...new Set(bgmIds)].sort((a, b) => a - b)
  const acquire = (index: number): Promise<T> =>
    index >= ids.length
      ? run()
      : withCoverFileLock(uid, ids[index], () => acquire(index + 1))
  return acquire(0)
}

function cleanupOrphanedCover(uid: number, bgmId: number): void {
  void withCoverFileLock(uid, bgmId, async () => {
    const current = oneStmt.get(uid, bgmId) as TrackRow | undefined
    if (current?.cover_mime) return
    await unlink(coverFilePath(uid, bgmId))
  }).catch(() => {})
}

// ── 数据版本号（app 覆盖上传的冲突检测，见 db.ts 的 tracks_rev 注释）──────────────
const revStmt = db.prepare('SELECT tracks_rev AS rev FROM users WHERE id = ?')
const bumpRevStmt = db.prepare('UPDATE users SET tracks_rev = tracks_rev + 1 WHERE id = ?')
const viewRevStmt = db.prepare('SELECT tracks_view_rev AS rev FROM users WHERE id = ?')
const bumpViewRevStmt = db.prepare('UPDATE users SET tracks_view_rev = tracks_view_rev + 1 WHERE id = ?')

const currentRev = (uid: number): number => (revStmt.get(uid) as { rev: number } | undefined)?.rev ?? 0
// 客户端有旧快照时只询问 revision；换章节索引后，即使用户没编辑过，也要让它重取一次
const currentViewRev = (uid: number, chapters = chapterIndex()): number =>
  ((viewRevStmt.get(uid) as { rev: number } | undefined)?.rev ?? 0) + (chapters?.viewVersion ?? 0) + 1

/** 任何会改动该用户追番数据的写入都要调 —— 漏一处,桌面端就会拿着过期 rev 静默覆盖掉网页的改动。 */
const bumpRev = (uid: number): void => {
  bumpRevStmt.run(uid)
}

const publishedReviewModesStmt = db.prepare<[number]>(
  `SELECT bgm_id, mode FROM review_contents WHERE user_id = ? AND published = 1`,
)

const readTracksSnapshot = db.transaction((uid: number) => {
  const chapters = chapterIndex()
  const rows = alignTrackRows(uid, listNewestFirstStmt.all(uid) as TrackRow[], chapters)
  const catalog = trackCatalog(rows.filter(r => r.bgm_id > 0).map(r => r.bgm_id), chapters?.index)
  const byBgm = new Map<number, string[]>()
  for (const row of publishedReviewModesStmt.all(uid) as { bgm_id: number; mode: string }[]) {
    const list = byBgm.get(row.bgm_id) ?? []
    if (row.mode === 'review' || row.mode === 'recommend') list.push(row.mode)
    byBgm.set(row.bgm_id, list)
  }
  const pending = rows.filter(r => r.bgm_id > 0 && (!r.cover || !r.air_date) &&
    !detailScheduled.has(`${uid}:${r.bgm_id}`) && needsDetail(r, catalog.get(r.bgm_id) ?? null)).slice(0, 20).map(row => ({ row, local: catalog.get(row.bgm_id) ?? null }))
  return {
    needsCalendar: rows.some(r => !r.air_weekday || !r.air_date || !r.cover),
    pending,
    rev: currentRev(uid),
    viewRev: currentViewRev(uid, chapters),
    data: rows.map(r => ({ ...toJson(r, chapters, true, catalog.get(r.bgm_id) ?? null), publishedReviews: byBgm.get(r.bgm_id) ?? [] })),
  }
})

const readSyncSnapshot = db.transaction((uid: number) => {
  const chapters = chapterIndex()
  const rows = alignTrackRows(uid, listByInsertStmt.all(uid) as TrackRow[], chapters)
  return {
    rev: playbackSyncRevision(uid),
    data: rows.map(row => toSyncJson(row, chapters)),
    playbackBindings: playbackBindingsForUser(uid, rows),
  }
})

function weekdayFromDate(date: unknown): number {
  if (typeof date !== 'string') return 0
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return 0
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay()
  return day === 0 ? 7 : day
}

async function calendarMetadata(): Promise<Map<number, CalendarMetadata>> {
  try {
    return await getCalendarMetadata()
  } catch {
    // 周历只是系统元数据补全;它临时不可用不能拖垮用户的追番读写。
    return new Map()
  }
}

const fillCalendarStmt = db.prepare(`
  UPDATE tracks
  SET air_weekday = CASE WHEN air_weekday = 0 THEN @air_weekday ELSE air_weekday END,
      air_date = CASE WHEN air_date = '' THEN @air_date ELSE air_date END,
      cover = CASE WHEN cover = '' THEN @cover ELSE cover END
  WHERE user_id = @user_id AND bgm_id = @bgm_id
`)

/**
 * 老记录没有每周放送日,用服务器已有的本季周历补齐,但**不动 updated_at / rev**:
 * 这是系统元数据回填、不是用户修改,否则一打开页面就会制造虚假的同步冲突。
 */
async function fillCalendarMetadata(uid: number): Promise<Map<number, CalendarMetadata>> {
  const metadata = await calendarMetadata()
  if (!metadata.size) return metadata
  const apply = db.transaction(() => {
    for (const row of listByInsertStmt.all(uid) as TrackRow[]) {
      const item = metadata.get(row.bgm_id)
      if (!item) continue
      if (row.air_weekday && row.air_date && row.cover) continue
      fillCalendarStmt.run({
        user_id: uid,
        bgm_id: row.bgm_id,
        air_weekday: item.weekday,
        air_date: item.airDate,
        cover: parseExtra(row.extra).catalogCover === false ? '' : item.cover,
      })
    }
  })
  apply.immediate()
  return metadata
}

const calendarFillInFlight = new Set<number>()

function fillCalendarMetadataLater(uid: number): void {
  if (calendarFillInFlight.has(uid)) return
  calendarFillInFlight.add(uid)
  void fillCalendarMetadata(uid)
    .catch(() => {
      /* 系统元数据后台回填失败不影响已经返回的用户状态，也不制造未处理 rejection。 */
    })
    .finally(() => {
      calendarFillInFlight.delete(uid)
    })
}

async function requireUid(c: Context): Promise<number | null> {
  const s = await getSession(c)
  return s ? s.uid : null
}

/**
 * 加番那一刻定总集数。
 *
 * 规则（判据只看 airDate，与 total 本身解耦，见 shared/anime-age.ts）：
 *   - 新番 → 一律 null。**哪怕这里查得到集数也不填** —— 在播番的集数 BGM 自己常常还没定，
 *     填一个会让「进度 / 总数」显示成假的确定值；`null` = 连载中、用户想填自己填。
 *   - 老番 → 查本地离线索引。命中就直接落库，用户加完番立刻看到集数，不用等后台那一轮回填。
 *   - 老番但离线索引给不出（还没重建 / 档里没这条的章节数据）→ 先 null，交给 fillDetailLater
 *     用在线详情补。
 *
 * 查的是本机 SQLite 单行主键命中，微秒级，不会拖慢「追番」按钮。
 */
function initialTotal(bgmId: number, airDate: string): number | null {
  if (bgmId <= 0) return findSharedAnime(bgmId)?.eps ?? null
  if (isRecentAir(airDate)) return null
  return epsOf(bgmId) || null
}

// 空数组和零分是归档结果，不等于没拿过资料；成功查过详情后即使没有海报也不再排队
function missingDetail(row: TrackRow, local: TrackCatalog | null | undefined): DetailField[] {
  const extra = parseExtra(row.extra)
  if (extra.detailChecked || subjectTypeOf(extra) !== 'anime' || local?.adult) return []
  const fields: DetailField[] = []
  if (local && !local.eps && !row.total_episodes && extra.episodeTotalMode !== 'manual' && !isRecentAir(local.date || row.air_date)) fields.push('total_episodes')
  if (!row.cover && (!local || (!local.cover && !local.coverChecked && extra.catalogCover !== false))) fields.push('cover')
  if (!row.air_date && !local?.date) fields.push('air_date')
  if (local?.tags == null && !local?.override?.tags && !parseList(row.bgm_tags).length) fields.push('bgm_tags')
  if (local?.aliases == null && !parseList(row.aliases).length) fields.push('aliases')
  if (local ? local.score == null && !row.score : !(row.score > 0)) fields.push('score')
  return fields
}

function needsDetail(row: TrackRow, local: TrackCatalog | null | undefined = localTrack(row.bgm_id)) {
  return missingDetail(row, local).length > 0
}

// 和番库共用元数据队列，同一进程中失败不再自动尝试；服务重启后符合条件才可能重新补
const detailScheduled = new Set<string>()
// provisionalTitle：从同好处加入、索引里查不到官方名时先借用分享者那条的标题（可能是对方的自定义标题）。
// 补全时只要标题仍是这份临时值就换成官方的；读者在等待期间自己改过就以读者为准
function fillDetailLater(existing: TrackRow, local: TrackCatalog | null, provisionalTitle?: { title: string; titleCn: string }): void {
  const { user_id: uid, bgm_id: bgmId } = existing
  if (bgmId <= 0 || isProtectedAnime(bgmId)) return
  if (local?.name) provisionalTitle = undefined
  if (!needsDetail(existing, local) && !provisionalTitle) return
  const key = `${uid}:${bgmId}`
  if (detailScheduled.has(key)) return
  detailScheduled.add(key)
  setTimeout(() => { void runDetail(existing, provisionalTitle) }, 0)
}

const activeDetails = new Set<number>()
async function runDetail(existing: TrackRow, provisionalTitle?: { title:string; titleCn:string }): Promise<MetadataRepair> {
  if (activeDetails.has(existing.id)) return { stale:true }
  activeDetails.add(existing.id)
  try {
    return await applyDetail(existing, provisionalTitle)
  } finally {
    activeDetails.delete(existing.id)
  }
}

async function applyDetail(existing: TrackRow, provisionalTitle?: { title:string; titleCn:string }): Promise<MetadataRepair> {
  const { user_id: uid, bgm_id: bgmId } = existing
  const recheck = oneStmt.get(uid, bgmId) as TrackRow | undefined
  if (recheck?.id !== existing.id || (!needsDetail(recheck) && !provisionalTitle)) return { stale:true }
  const target = { source: 'detail' as const, bgmId, trackId: recheck.id }
  const started = Date.now()
  let stage: BackfillStage = 'subject'
  try {
    const d = await scheduleBgmMetadataRequest(() => fetchSubjectDetail(bgmId))
    if (isProtectedAnime(bgmId)) return { stale:true }
    stage = 'save'
    const apply = db.transaction(() => {
      // 网络返回后必须重新读。等待期间 app 同步可能已经写入了更完整的数据，后台补全只填
      // 此刻仍为空的字段，绝不拿请求前的旧快照覆盖新值。
      const current = oneStmt.get(uid, bgmId) as TrackRow | undefined
      if (current?.id !== recheck.id) return

      const sets: string[] = []
      const args: unknown[] = []
      if (provisionalTitle && parseExtra(current.extra).catalogTitle !== false && (d.name.trim() || d.nameCn.trim())
        && current.title === provisionalTitle.title && current.title_cn === provisionalTitle.titleCn) {
        sets.push('title = ?', 'title_cn = ?')
        args.push(d.name.trim() || current.title, d.nameCn.trim())
      }
      if (d.tags.length && parseList(current.bgm_tags).length === 0) {
        sets.push('bgm_tags = ?')
        args.push(JSON.stringify(d.tags))
      }
      if (d.aliases.length && parseList(current.aliases).length === 0) {
        sets.push('aliases = ?')
        args.push(JSON.stringify(d.aliases))
      }
      if (!current.air_weekday && weekdayFromDate(d.date)) {
        sets.push('air_weekday = ?')
        args.push(weekdayFromDate(d.date))
      }
      if (d.date && !current.air_date) {
        sets.push('air_date = ?')
        args.push(d.date)
      }
      if (d.score > 0 && !(current.score > 0)) {
        sets.push('score = ?')
        args.push(d.score)
      }
      if (d.cover && !current.cover && parseExtra(current.extra).catalogCover !== false) {
        sets.push('cover = ?')
        args.push(d.cover)
      }
      // 老番集数兜底 —— 走到这儿说明 initialTotal 时离线索引没给出值（索引还没重建 / 档里没这条的
      // 章节数据）。**用 d.date 而不是 current.air_date 判新老**：详情刚把日期补上，此刻库里
      // 那列可能还是空的，空串会被当成新番、白白错过这次补集数的机会。
      // 仍为空才写：用户在这 800~2000ms 里手填了的话，以用户为准。
      const total = current.total_episodes
      const indexedTotal = total == null ? epsOf(bgmId, d.eps) : 0
      if (indexedTotal > 0 && total == null && parseExtra(current.extra).episodeTotalMode !== 'manual' && !isRecentAir(d.date || current.air_date)) {
        sets.push('total_episodes = ?')
        args.push(indexedTotal)
      }
      // 详情请求本来就会执行；顺手把权威别名补进已晋升的共享条目，不增加任何 BGM 请求。
      // 该 UPDATE 只命中已有补充行，本地索引加番或普通详情回填不会凭空创建共享记录。
      enrichSearchAddition(bgmId, d.aliases, d.date)
      // 只记下“查过详情”不算补到了资料
      const fields = (Object.keys(detailFields) as DetailField[]).filter(field => sets.includes(field + ' = ?'))
      const checked = JSON.stringify({ ...parseExtra(current.extra), detailChecked: true })
      if (checked.length <= MAX_EXTRA_BYTES) {
        sets.push('extra = ?')
        args.push(checked)
      }
      if (!sets.length) return fields

      // **不动 updated_at、也不 bump rev**:这是系统回填不是用户操作。动了 rev 的话,一次纯粹的
      // 标签补全就会把桌面端顶出 409、让它误以为「网页那边有人改过」。
      db.prepare(`UPDATE tracks SET ${sets.join(', ')} WHERE user_id = ? AND bgm_id = ?`)
        .run(...args, uid, bgmId)
      bumpViewRevStmt.run(uid)
      return fields
    })
    const fields = apply.immediate()
    if (!fields) return { stale:true }
    const followup = recordFollowup(target, fields.length ? 'detail' : 'unchanged', fields)
    if (!d.tags.length && pendingMetadata().some(row => row.source === 'import' && row.trackId === target.trackId && row.bgmId === bgmId)) {
      recordFollowup({ ...target, source:'import' },'noTags')
    }
    if (fields.length) tally('metadata', { added: true, aliases: fields.includes('aliases'), tags: fields.includes('bgm_tags'), followup })
    return { fields }
  } catch (error) {
    const errorCode = recordFailure(target, stage, error, started)
    if (errorCode === 'HTTP 429') noteMetadataRateLimit()
    return { errorCode }
  }
}

// 只返回本进程可核验的标识，管理员看不到用户、私人标题和追番行号
const gapSecret = randomBytes(32)
function gapKey(row:TrackRow) {
  return createHmac('sha256',gapSecret).update([row.id,row.bgm_id,row.user_id].join(':')).digest('hex')
}

export function metadataGaps(): MetadataGap[] {
  const pending = pendingMetadata()
  const gaps: MetadataGap[] = []
  const page = db.prepare<[number],TrackRow>('SELECT * FROM tracks WHERE id > ? AND bgm_id > 0 ORDER BY id LIMIT 300')
  let cursor = 0
  for (;;) {
    const rows = page.all(cursor)
    if (!rows.length) break
    cursor = rows[rows.length-1].id
    const catalog = trackCatalog([...new Set(rows.map(row => row.bgm_id))])
    for (const row of rows) {
      const bgmId = row.bgm_id
      const local = catalog.get(bgmId)
      if (local?.adult || isProtectedAnime(bgmId)) continue
      const fields = missingDetail(row,local)
      if (!fields.length) continue
      const traced = pending.some(item => item.trackId === row.id && item.bgmId === bgmId)
      gaps.push({ key:gapKey(row), bgmId, title:local?.name_cn || local?.name || '', fields, traced })
    }
  }
  return gaps.sort((a,b) => Number(b.traced)-Number(a.traced))
}

export async function repairMetadata(bgmId:number, key:string): Promise<MetadataRepair> {
  if (isProtectedAnime(bgmId)) return { stale:true }
  const row = db.prepare<[number],TrackRow>('SELECT * FROM tracks WHERE bgm_id = ?').all(bgmId).find(r => gapKey(r) === key)
  if (!row || !needsDetail(row)) return { stale:true }
  detailScheduled.add(row.user_id + ':' + bgmId)
  return runDetail(row)
}

// ── 从 Bangumi 导入 ────────────────────────────────────────────────────────────

export interface BgmImportStatus {
  state: 'running' | 'done' | 'error'
  total: number
  processed: number
  added: number
  updated: number
  failed: number
  error: string | null
}

const BGM_STATUS: Record<BgmCollectionAnime['collectionType'], Status> = {
  1: 'plan',
  2: 'done',
  3: 'watching',
  4: 'considering',
  5: 'considering',
}

const importTasks = new Map<number, BgmImportStatus>()
const importTaskTargets = new Map<number, string>()
const importInFlight = new Set<number>()
const IMPORT_HOURLY_CAP = 12
const IMPORT_FAIL_STREAK_LIMIT = 3
const IMPORT_COOLDOWN_MS = 10 * 60_000
let importHourStart = 0
let importHourCount = 0
let importFailStreak = 0
let importCooldownUntil = 0

function idleImportStatus(): BgmImportStatus {
  return { state: 'done', total: 0, processed: 0, added: 0, updated: 0, failed: 0, error: null }
}

function importGate(now: number): string | null {
  if (now < importCooldownUntil) {
    return `Bangumi 导入暂时冷却中，约 ${Math.ceil((importCooldownUntil - now) / 60000)} 分钟后再试`
  }
  if (now - importHourStart >= 3600_000) {
    importHourStart = now
    importHourCount = 0
  }
  if (importHourCount >= IMPORT_HOURLY_CAP) return 'Bangumi 导入已达本小时上限，请稍后再试'
  return null
}

function importedTotal(item: BgmCollectionAnime, airDate: string, previous?: TrackRow): number | null {
  if (previous && parseExtra(previous.extra).episodeTotalMode === 'manual') return previous.total_episodes
  if (isRecentAir(airDate)) return null
  return epsOf(item.bgmId, item.eps) || previous?.total_episodes || null
}

function applyBgmImport(uid: number, items: BgmCollectionAnime[]): { added: number; updated: number; orphaned: number[] } {
  const now = Date.now()
  const orphaned: number[] = []
  const catalog = trackCatalog(items.map(item => item.bgmId))
  const apply = db.transaction(() => {
    orphaned.length = 0
    let added = 0
    let updated = 0

    for (const item of items) {
      const previous = oneStmt.get(uid, item.bgmId) as TrackRow | undefined
      const status = BGM_STATUS[item.collectionType]
      if (!previous) {
        const total = importedTotal(item, item.airDate)
        insertAnime({
          user_id: uid,
          bgm_id: item.bgmId,
          status,
          episode: item.episode > 0 && total != null ? Math.min(item.episode, total) : item.episode,
          total_episodes: total,
          title: item.title,
          title_cn: item.titleCn,
          cover: item.cover,
          air_weekday: weekdayFromDate(item.airDate),
          air_date: item.airDate,
          score: item.score,
          bgm_tags: '[]',
          user_tags: '[]',
          aliases: '[]',
          extra: '{}',
          observe_count: 0,
          updated_at: now,
        }, catalog.get(item.bgmId) ?? null)
        added++
        continue
      }

      const airDate = item.airDate || previous.air_date
      const total = importedTotal(item, airDate, previous)
      const derivedWeekday = weekdayFromDate(airDate)
      const hasBgmCover = item.cover.length > 0
      importUpdateStmt.run({
        user_id: uid,
        bgm_id: item.bgmId,
        status,
        episode: item.episode > 0
          ? total != null && total > 0 ? Math.min(item.episode, total) : item.episode
          : previous.episode,
        total_episodes: total,
        title: item.title || previous.title,
        title_cn: item.titleCn || previous.title_cn,
        cover: item.cover || previous.cover,
        cover_mime: hasBgmCover ? '' : previous.cover_mime,
        air_weekday: derivedWeekday || previous.air_weekday,
        air_date: airDate,
        score: item.score > 0 ? item.score : previous.score,
        updated_at: now,
      })
      if (hasBgmCover && previous.cover_mime) {
        coverChange(uid,item.bgmId,uid,'BGM 导入移除个人封面',previous.title_cn || previous.title)
        orphaned.push(item.bgmId)
      }
      updated++
    }

    // 重复导入也属于一次明确的用户写入：已有行会按 BGM 再合并，并且 rev 每批只递增一次。
    if (items.length > 0) bumpRev(uid)
    return { added, updated }
  })
  const result = apply.immediate()
  return { ...result, orphaned: [...orphaned] }
}

// 收藏列表不带标签，沿用分页的节流队列补详情。导入已经完成，失败只记在后台任务，不重新导入或修改同步版本
async function backfillImportTags(uid: number, bgmIds: number[]): Promise<void> {
  const catalog = trackCatalog(bgmIds)
  for (const bgmId of bgmIds) {
    if (catalog.get(bgmId)?.tags != null) continue
    const current = oneStmt.get(uid, bgmId) as TrackRow | undefined
    if (!current || parseList(current.bgm_tags).length > 0) continue
    const target = { source: 'import' as const, bgmId, trackId: current.id }
    const started = Date.now()
    let stage: BackfillStage = 'subject'
    try {
      if (isProtectedAnime(bgmId)) continue
      const detail = await pacedRequest(() => fetchSubjectDetail(bgmId))
      if (isProtectedAnime(bgmId)) continue
      stage = 'save'
      const recheck = oneStmt.get(uid, bgmId) as TrackRow | undefined
      if (recheck?.id !== current.id || parseList(recheck.bgm_tags).length > 0) continue
      if (!detail.tags.length) {
        recordFollowup(target, 'noTags')
        continue
      }
      db.prepare('UPDATE tracks SET bgm_tags = ? WHERE user_id = ? AND bgm_id = ?')
        .run(JSON.stringify(detail.tags), uid, bgmId)
      const followup = recordFollowup(target, 'tags')
      tally('metadata',{added:true,tags:true,followup})
    } catch (error) {
      if (recordFailure(target, stage, error, started) === 'HTTP 429') {
        noteMetadataRateLimit()
        return
      }
    }
  }
}

function noteImportFailure(error: unknown, now: number): void {
  if (!(error instanceof BgmCollectionError)) return
  if (!['rate_limited', 'network', 'upstream', 'invalid_response'].includes(error.kind)) return
  importFailStreak++
  if (importFailStreak >= IMPORT_FAIL_STREAK_LIMIT) {
    importCooldownUntil = now + IMPORT_COOLDOWN_MS
    importFailStreak = 0
  }
}

async function runBgmImport(uid: number, bgmUserId: string, task: BgmImportStatus): Promise<void> {
  const items: BgmCollectionAnime[] = []
  const seen = new Set<number>()
  let offset = 0
  let requestCount = 0
  try {
    while (task.total === 0 || task.processed < task.total) {
      requestCount++
      console.info(`[bgm-import] uid=${uid} page=${requestCount} offset=${offset}`)
      const page = await fetchBgmCollectionPage(bgmUserId, offset)
      if (offset === 0) {
        if (page.total > MAX_TRACKS) throw new Error(`Bangumi 收藏超过 ${MAX_TRACKS} 部，无法一次导入`)
        task.total = page.total
        if (page.total === 0) break
      } else if (page.total !== task.total) {
        throw new BgmCollectionError('Bangumi 收藏在导入期间发生了变化，请重新导入', 'invalid_response')
      }

      const expected = Math.min(BGM_COLLECTION_PAGE_SIZE, task.total - offset)
      if (page.data.length < expected) {
        throw new BgmCollectionError('Bangumi 返回的收藏数据不完整，请稍后再试', 'invalid_response')
      }
      for (const raw of page.data.slice(0, expected)) {
        task.processed++
        const item = normalizeBgmCollectionAnime(raw)
        if (!item || seen.has(item.bgmId)) {
          task.failed++
          continue
        }
        seen.add(item.bgmId)
        items.push(item)
      }
      offset += BGM_COLLECTION_PAGE_SIZE
    }

    const result = applyBgmImport(uid, items)
    task.added = result.added
    task.updated = result.updated
    task.state = 'done'
    task.error = null
    importFailStreak = 0
    for (const bgmId of result.orphaned) cleanupOrphanedCover(uid, bgmId)
    console.info(
      `[bgm-import] uid=${uid} done total=${task.total} added=${task.added} updated=${task.updated} failed=${task.failed} requests=${requestCount}`,
    )
    // 不 await：任务已标记 done，finally 马上释放导入锁；标签回填留在后台慢慢跑，
    // 不拖导入本身的完成时间，用户可以立刻发起下一次导入。
    void backfillImportTags(uid, items.map((item) => item.bgmId))
  } catch (error) {
    task.state = 'error'
    task.error = error instanceof Error ? error.message : 'Bangumi 导入失败'
    noteImportFailure(error, Date.now())
    console.warn(`[bgm-import] uid=${uid} failed requests=${requestCount}: ${task.error}`)
  } finally {
    importInFlight.delete(uid)
  }
}

function startBgmImport(
  uid: number,
  bgmUserId: string,
  now = Date.now(),
): { status?: BgmImportStatus; error?: string; statusCode?: 409 | 429 } {
  if (importInFlight.has(uid)) {
    const current = importTasks.get(uid)
    if (importTaskTargets.get(uid) === bgmUserId && current?.state === 'running') return { status: current }
    return { error: '已有另一个 Bangumi 导入任务正在进行', statusCode: 409 }
  }
  const gateError = importGate(now)
  if (gateError) return { error: gateError, statusCode: 429 }

  const status: BgmImportStatus = {
    state: 'running',
    total: 0,
    processed: 0,
    added: 0,
    updated: 0,
    failed: 0,
    error: null,
  }
  importHourCount++
  importTasks.set(uid, status)
  importTaskTargets.set(uid, bgmUserId)
  importInFlight.add(uid)
  void runBgmImport(uid, bgmUserId, status)
  return { status }
}

tracks.get('/', async (c) => {
  const started = performance.now()
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const owner = c.req.header('X-Tracks-Owner')
  if (owner !== undefined && owner !== String(uid)) return c.json({ error: '账号已变化，请重新打开追番', code: 'OWNER_CHANGED' }, 409)
  const { pending, needsCalendar, ...snapshot } = readTracksSnapshot.immediate(uid)
  if (needsCalendar) fillCalendarMetadataLater(uid)
  for (const { row, local } of pending) fillDetailLater(row, local)
  c.header('Server-Timing', `snapshot;dur=${(performance.now() - started).toFixed(1)}`)
  if (c.req.header('Accept')?.includes('application/x-ndjson')) {
    const counts = { all: 0, watching: 0, plan: 0, considering: 0, done: 0 }
    for (const track of snapshot.data) {
      if (track.subjectType !== 'anime') continue
      counts.all++
      if (STATUSES.includes(track.status as Status)) counts[track.status as Status]++
    }
    const weekday = Number(c.req.header('X-Calendar-Day'))
    const order = snapshot.data.map((track, index) => ({ index, priority: track.subjectType === 'anime' ? 1 + Number(track.airWeekday === weekday && track.status !== 'done' && isRecentAir(track.airDate)) : 0 }))
      .sort((a, b) => b.priority - a.priority || a.index - b.index)
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8')
    c.header('X-Accel-Buffering', 'no')
    c.header('Cache-Control', 'no-store')
    return stream(c, async output => {
      const total = snapshot.data.length
      let sent = 0
      do {
        if (output.aborted) return
        const indices = order.slice(sent, sent + (sent === 0 ? 18 : 64)).map(item => item.index)
        sent += indices.length
        await output.write(JSON.stringify({ rev: snapshot.rev, viewRev: snapshot.viewRev, total, counts, indices, data: indices.map(index => snapshot.data[index]), done: sent === total }) + '\n')
        if (sent <= 18) console.info(`[tracks:stream] id=${c.res.headers.get('X-Request-ID') ?? '-'} first=${sent}/${total} server=${Math.round(performance.now() - started)}ms`)
      } while (sent < total)
    }, async error => { console.error('[tracks:stream] transfer interrupted', error) })
  }
  return c.json(snapshot)
})

tracks.get('/revision', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  return c.json({ rev: currentRev(uid), viewRev: currentViewRev(uid) })
})

tracks.post('/import/bgm', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return c.json({ error: '请求格式错误' }, 400)
  const bgmUserId = typeof body.bgmUserId === 'string' ? body.bgmUserId.trim() : ''
  if (!bgmUserId) return c.json({ error: '请输入 Bangumi UID 或用户名' }, 400)
  if (bgmUserId.length > 100 || /[\u0000-\u001f\u007f]/.test(bgmUserId)) {
    return c.json({ error: 'Bangumi UID 或用户名不合法' }, 400)
  }

  const started = startBgmImport(uid, bgmUserId)
  if (started.error) return c.json({ error: started.error }, started.statusCode ?? 429)
  return c.json(started.status!, 202)
})

tracks.get('/import/bgm/status', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  return c.json(importTasks.get(uid) ?? idleImportStatus())
})

class PlaybackProgressError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) { super(message) }
}

const readPlaybackTrack = db.transaction((uid: number, id: number) => {
  const row = oneStmt.get(uid, id) as TrackRow | undefined
  return row && alignTrackRows(uid, [row], chapterIndex())[0]
})

tracks.get('/:bgmId/playback-progress', async c => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const id = Number(c.req.param('bgmId'))
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: '条目编号不正确' }, 400)
  const row = readPlaybackTrack.immediate(uid, id)
  if (!row) return c.json({ error: '先将这部番加入手帐，再记录进度' }, 404)
  c.header('Cache-Control', 'no-store')
  return c.json({ ownerId: uid, revision: currentRev(uid), episode: row.episode, title: row.title_cn || row.title, totalEpisodes: row.total_episodes })
})

tracks.post('/add', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '登录后才能加入追番', code: 'AUTH_REQUIRED' }, 401)
  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || typeof body.bgmId !== 'number' || !isCatalogAnimeId(body.bgmId)) {
    return c.json({ error: '加番请求格式不正确', code: 'INVALID_TRACK' }, 400)
  }
  if (body.expectedOwner !== uid) return c.json({ error: '账号已变化，请重新打开加番', code: 'OWNER_CHANGED' }, 409)

  const { bgmId, title, titleCn, airDate, score, cover = '', airWeekday = 0 } = body
  if (typeof title !== 'string' || typeof titleCn !== 'string' || !(title.trim() || titleCn.trim())
    || title.length > 1024 || titleCn.length > 1024 || typeof airDate !== 'string' || airDate.length > 32
    || typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 10
    || typeof cover !== 'string' || cover.length > 2000
    || typeof airWeekday !== 'number' || !Number.isInteger(airWeekday) || airWeekday < 0 || airWeekday > 7) {
    return c.json({ error: '番剧资料格式不正确，请重新搜索', code: 'INVALID_TRACK' }, 400)
  }

  const now = Date.now()
  const shared = findSharedAnime(bgmId)
  if (isSharedAnimeId(bgmId) && !shared) return c.json({ error: '公开资料已不存在，请重新搜索', code: 'CATALOG_NOT_FOUND' }, 404)
  const local = localTrack(bgmId)
  const candidate = verifySearchAdditionToken(body.searchAdditionToken, bgmId, now)
  const saved = db.transaction(() => {
    // 丢了回执或两页同时点加番时，只返回现有记录，不重置进度、状态或自定义封面。
    const existing = oneStmt.get(uid, bgmId) as TrackRow | undefined
    if (existing) return { row: existing, created: false }
    const retained = protectedWork(bgmId)
    insertAnime({
      user_id: uid, bgm_id: bgmId, status: 'plan', episode: 0,
      total_episodes: initialTotal(bgmId, retained?.date ?? airDate), title: retained ? retained.name : shared ? (shared.name || shared.name_cn) : title, title_cn: retained?.name_cn ?? shared?.name_cn ?? titleCn, cover: retained || shared ? '' : cover,
      air_weekday: retained ? weekdayFromDate(retained.date) : shared ? weekdayFromDate(shared.date) : airWeekday || weekdayFromDate(airDate), air_date: retained?.date ?? shared?.date ?? airDate, score: retained ? retained.score : shared ? 0 : score,
      bgm_tags: retained?.tags ?? shared?.tags ?? '[]', user_tags: '[]', aliases: retained?.aliases ?? shared?.aliases ?? '[]', extra: '{}', observe_count: 0, updated_at: now,
    }, local)
    if (candidate) saveSearchAddition(candidate, now)
    bumpRev(uid)
    return { row: oneStmt.get(uid, bgmId) as TrackRow, created: true }
  }).immediate()

  if (saved.created) {
    try { fillDetailLater(saved.row, local) } catch (error) {
      console.warn(`[tracks] 排队补全条目 ${bgmId} 失败:`, error)
    }
  }
  return c.json(toJson(saved.row, chapterIndex(), true, local), saved.created ? 201 : 200)
})

tracks.put('/:bgmId', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)

  const bgmId = Number(c.req.param('bgmId'))
  if (!Number.isSafeInteger(bgmId) || bgmId === 0) return c.json({ error: 'bgmId 不合法' }, 400)
  const shared = findSharedAnime(bgmId)
  if (isSharedAnimeId(bgmId) && !shared) return c.json({ error: '公开资料已不存在' }, 404)

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const local = localTrack(bgmId)
  if ('communitySource' in body) {
    if (body.expectedOwner !== uid) return c.json({ error: '账号已变化，请重新打开这页', code: 'OWNER_CHANGED' }, 409)
    // 公开性与是否已有记录在同一写事务内确认，另一个标签页刚保存也只回读，不覆盖
    const saved = db.transaction(() => {
      const item = publicAnimeForAction(bgmId, body.communitySource)
      if (!item) return null
      const existing = oneStmt.get(uid, bgmId) as TrackRow | undefined
      if (existing) return { row: existing, created: false, provisional: undefined }
      const now = Date.now()
      insertAnime({ user_id: uid, bgm_id: bgmId, status: 'plan', episode: 0,
        total_episodes: initialTotal(bgmId, item.airDate), title: item.name, title_cn: item.name_cn,
        cover: '', air_weekday: weekdayFromDate(item.airDate), air_date: item.airDate, score: 0,
        bgm_tags: '[]', user_tags: '[]', aliases: '[]', extra: '{}', observe_count: 0, updated_at: now }, local)
      bumpRev(uid)
      return { row: oneStmt.get(uid, bgmId) as TrackRow, created: true, provisional: item.titleOfficial ? undefined : { title: item.name, titleCn: item.name_cn } }
    }).immediate()
    if (!saved) return c.json({ error: '这部作品的公开分享已不可用', code: 'PUBLIC_ANIME_UNAVAILABLE' }, 404)
    if (saved.created) fillDetailLater(saved.row, local, saved.provisional)
    return c.json(toJson(saved.row, chapterIndex(), true, local))
  }

  let playbackProgress: { ownerId: number; revision: number } | null = null
  if ('playbackProgress' in body) {
    const guard = body.playbackProgress as Record<string, unknown> | null
    if (!guard || typeof guard !== 'object' || Array.isArray(guard)
      || typeof guard.ownerId !== 'number' || !Number.isSafeInteger(guard.ownerId)
      || typeof guard.revision !== 'number' || !Number.isSafeInteger(guard.revision) || guard.revision < 0
      || typeof body.episode !== 'number' || !Number.isSafeInteger(body.episode) || body.episode < 1
      || Object.keys(body).some(key => !['episode', 'playbackProgress'].includes(key))) return c.json({ error: '播放进度请求格式不正确' }, 400)
    if (guard.ownerId !== uid) return c.json({ error: '账号已变化，请重新打开播放页' }, 409)
    playbackProgress = { ownerId: guard.ownerId, revision: guard.revision }
  }
  const customCreation = isPrivateAnimeId(bgmId) && !oneStmt.get(uid, bgmId)
  if (customCreation && sharedAnimeForTrack(uid, bgmId) !== undefined) return c.json({ error: '这条手帐已关联公开资料，请刷新追番' }, 409)
  const customTitle = typeof body.title === 'string' ? body.title.trim() : ''
  if (customCreation || (isPrivateAnimeId(bgmId) && 'title' in body)) {
    if (!customTitle) return c.json({ error: '自定义番名不能为空' }, 400)
    if (customTitle.length > 200) return c.json({ error: '自定义番名过长' }, 400)
  }
  const now = Date.now()
  // 客户端提交的标题不能直接进入全站共享目录。只有服务端在线搜索签发过、且 bgmId
  // 与当前路径一致的候选才有资格在「确实插入新追番」时晋升为持久补充记录。
  const searchAddition = verifySearchAdditionToken(body.searchAdditionToken, bgmId, now)

  const hasStatus = 'status' in body
  const nextStatus = hasStatus && STATUSES.includes(body.status as Status)
    ? (body.status as Status)
    : undefined
  if (hasStatus && !nextStatus) return c.json({ error: 'status 不合法' }, 400)

  // 观望次数：非负整数，不设上限（用户硬要一直观望不拦；跟评分类字段有意区分）
  const hasObserve = 'observeCount' in body
  const nextObserve = Number(body.observeCount)
  if (hasObserve && (!Number.isInteger(nextObserve) || nextObserve < 0)) {
    return c.json({ error: 'observeCount 不合法' }, 400)
  }

  // 归属时间：用户在时间线里手动挪这部番所在的年份 / 季度。不能晚于现在。
  const hasCreatedAt = 'createdAt' in body
  const nextCreatedAt = Number(body.createdAt)
  if (hasCreatedAt && (!Number.isInteger(nextCreatedAt) || nextCreatedAt <= 0 || nextCreatedAt > now)) {
    return c.json({ error: 'createdAt 不合法' }, 400)
  }

  const hasEpisode = 'episode' in body
  const nextEpisode = Number(body.episode)
  if (hasEpisode && (!Number.isInteger(nextEpisode) || nextEpisode < 0)) {
    return c.json({ error: 'episode 不合法' }, 400)
  }

  const hasTotal = 'totalEpisodes' in body
  const nextTotal = hasTotal ? asTotal(body.totalEpisodes) : null
  if (hasTotal && nextTotal === undefined) return c.json({ error: 'totalEpisodes 不合法' }, 400)

  // 网图 URL 编辑封面。本地文件上传走单独的 POST /:bgmId/cover（multipart），不经这里 ——
  // 这条 PUT 是纯 JSON body，塞不下二进制。
  const hasCover = 'cover' in body
  const nextCover = hasCover ? String(body.cover ?? '').trim() : ''
  if (hasCover && nextCover.length > 2000) return c.json({ error: '封面地址过长' }, 400)

  // 鉴赏神回：具体集号数组 + 集号→备注。两个字段都收在 extra 里，跟 app 端共用同一份存储，
  // 但更新时只动这两个 key，extra 里 app 写的其它字段原样保留（沉默 ≠ 置空）。
  const hasGoodEpisodes = 'goodEpisodes' in body
  if (hasGoodEpisodes && !Array.isArray(body.goodEpisodes)) return c.json({ error: 'goodEpisodes 不合法' }, 400)
  const hasGoodEpisodeNotes = 'goodEpisodeNotes' in body
  if (hasGoodEpisodeNotes && (!body.goodEpisodeNotes || typeof body.goodEpisodeNotes !== 'object' || Array.isArray(body.goodEpisodeNotes))) {
    return c.json({ error: 'goodEpisodeNotes 不合法' }, 400)
  }

  // 最爱值：同样收在 extra 里，跟鉴赏神回一套逻辑。
  const hasFavorite = 'favorite' in body
  if (hasFavorite && !Number.isFinite(Number(body.favorite))) return c.json({ error: 'favorite 不合法' }, 400)

  let nextUserTags: string[] | undefined
  if ('userTags' in body) {
    const list = Array.isArray(body.userTags) ? body.userTags : null
    if (!list) return c.json({ error: 'userTags 不合法' }, 400)
    nextUserTags = [...new Set(
      list
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter(Boolean),
    )]
    if (nextUserTags.length > USER_TAG_MAX_COUNT) {
      return c.json({ error: `自定义标签最多 ${USER_TAG_MAX_COUNT} 个` }, 400)
    }
    if (nextUserTags.some((t) => [...t].length > USER_TAG_MAX_LEN)) {
      return c.json({ error: `单个标签最长 ${USER_TAG_MAX_LEN} 字` }, 400)
    }
  }

  // BGM 详情不再阻塞用户写入。事务拿到写锁后重新判断记录是否存在，因此即使两个设备
  // 同时新增同一条，也不会使用 await 前的旧判断撞 UNIQUE；数据写入和 rev 永远一起提交。
  const write = db.transaction((): { row: TrackRow; fillDetail: boolean; orphanedCover: boolean; error?: string } => {
    const stored = oneStmt.get(uid, bgmId) as TrackRow | undefined
    const prev = stored && alignTrackRows(uid, [stored], chapterIndex())[0]
    if (prev && body.addOnly === true) return { row: prev, fillDetail: false, orphanedCover: false }
    if (playbackProgress) {
      if (!prev) throw new PlaybackProgressError('手帐记录已移除，请返回手帐确认', 404)
      if (currentRev(uid) !== playbackProgress.revision) throw new PlaybackProgressError('手帐已在其他页面更新，请重新读取后确认', 409)
      if (prev.total_episodes != null && prev.total_episodes > 0 && nextEpisode > prev.total_episodes) throw new PlaybackProgressError('当前集数超过手帐总集数，请返回手帐确认', 400)
      if (nextEpisode <= prev.episode) return { row: prev, fillDetail: false, orphanedCover: false }
    }
    if (!prev) {
      const retained = protectedWork(bgmId)
      const airDate = retained?.date ?? shared?.date ?? String(body.airDate ?? '')
      const insertedTotal = isPrivateAnimeId(bgmId)
        ? (hasTotal ? nextTotal : null)
        : initialTotal(bgmId, airDate)
      const insertedEpisode = isPrivateAnimeId(bgmId) && hasEpisode
        ? (insertedTotal != null ? Math.min(nextEpisode, insertedTotal) : nextEpisode)
        : 0
      insertAnime({
        user_id: uid,
        bgm_id: bgmId,
        status: nextStatus ?? 'watching',
        episode: insertedEpisode,
        total_episodes: hasTotal && bgmId > 0 ? nextTotal ?? null : insertedTotal ?? null,
        title: retained ? retained.name : shared ? (shared.name || shared.name_cn) : isPrivateAnimeId(bgmId) ? customTitle : String(body.title ?? ''),
        title_cn: retained?.name_cn ?? shared?.name_cn ?? String(body.titleCn ?? ''),
        cover: shared || retained ? '' : String(body.cover ?? ''),
        air_weekday: Number(body.airWeekday) || weekdayFromDate(airDate),
        air_date: airDate,
        score: retained ? retained.score : shared ? 0 : Number(body.score) || 0,
        bgm_tags: retained?.tags ?? shared?.tags ?? '[]',
        user_tags: JSON.stringify(nextUserTags ?? []),
        aliases: retained?.aliases ?? shared?.aliases ?? '[]',
        extra: (hasGoodEpisodes || hasGoodEpisodeNotes || hasFavorite || hasTotal)
          ? JSON.stringify({
              ...(hasTotal && bgmId > 0 ? { episodeTotalMode: 'manual' } : {}),
              goodEpisodes: normalizeGoodEpisodes(body.goodEpisodes),
              goodEpisodeNotes: normalizeGoodEpisodeNotes(body.goodEpisodeNotes, normalizeGoodEpisodes(body.goodEpisodes)),
              ...(hasFavorite ? { favorite: normalizeFavorite(body.favorite) } : {}),
            })
          : '{}', // 网页端建的记录默认没有 app 专属字段；app 上传时才会填
        observe_count: hasObserve ? nextObserve : 0,
        updated_at: now,
      }, local)
      if (searchAddition) saveSearchAddition(searchAddition, now)
      bumpRev(uid)
      return { row: oneStmt.get(uid, bgmId) as TrackRow, fillDetail: true, orphanedCover: false }
    }

    // 更新只写 body 里明确给了的字段；没给的一个都不碰。
    const sets: string[] = []
    const args: unknown[] = []
    if (playbackProgress && (prev.status === 'plan' || prev.status === 'considering')) {
      sets.push('status = ?')
      args.push('watching')
    }
    if (hasStatus) {
      sets.push('status = ?')
      args.push(nextStatus)
    }
    if (hasEpisode) {
      // 夹到总集数上限 —— 跟 app 的 normalize 一致（用户可能把总集数改小到已看集数以下）
      const total = hasTotal ? nextTotal : prev.total_episodes
      sets.push('episode = ?')
      args.push(total != null && total > 0 ? Math.min(nextEpisode, total) : nextEpisode)
    }
    if (hasTotal) {
      sets.push('total_episodes = ?')
      args.push(nextTotal)
      // 总集数改小了 → 已看集数跟着夹住（body 里没同时给 episode 时也要处理）
      if (nextTotal != null && !hasEpisode && prev.episode > nextTotal) {
        sets.push('episode = ?')
        args.push(nextTotal)
      }
    }
    if (hasObserve) {
      sets.push('observe_count = ?')
      args.push(nextObserve)
    }
    if (hasCreatedAt) {
      sets.push('created_at = ?')
      args.push(nextCreatedAt)
    }
    if (nextUserTags !== undefined) {
      sets.push('user_tags = ?')
      args.push(JSON.stringify(nextUserTags))
    }
    const rename = bgmId > 0 && ('title' in body || 'titleCn' in body)
    if (rename) {
      for (const field of ['title', 'titleCn'] as const) {
        if (!(field in body)) continue
        const value = body[field]
        if (typeof value !== 'string' || value.length > 1024) {
          return { row: prev, fillDetail: false, orphanedCover: false, error: '番名格式不正确' }
        }
        sets.push(field === 'title' ? 'title = ?' : 'title_cn = ?')
        args.push(value.trim())
      }
    }
    if (hasCover) {
      sets.push('cover = ?', 'cover_mime = ?')
      // 手填网图 URL 顶替掉本地上传：这条不再是 local 哨兵值，cover_mime 归零。
      args.push(nextCover, '')
    }
    if (hasGoodEpisodes || hasGoodEpisodeNotes || hasFavorite || hasTotal || hasCover || rename) {
      const prevExtra = parseExtra(prev.extra)
      const nextEpisodes = hasGoodEpisodes ? normalizeGoodEpisodes(body.goodEpisodes) : normalizeGoodEpisodes(prevExtra.goodEpisodes)
      const nextNotes = normalizeGoodEpisodeNotes(
        hasGoodEpisodeNotes ? body.goodEpisodeNotes : prevExtra.goodEpisodeNotes,
        nextEpisodes,
      )
      const nextFavorite = hasFavorite ? normalizeFavorite(body.favorite) : normalizeFavorite(prevExtra.favorite)
      const nextExtraStr = JSON.stringify({
        ...prevExtra,
        ...(hasCover ? { catalogCover: false } : {}),
        ...(rename ? { catalogTitle: false } : {}),
        ...(hasGoodEpisodes || hasGoodEpisodeNotes ? { goodEpisodes: nextEpisodes, goodEpisodeNotes: nextNotes, goodEpisodeTimes: readTimes(prevExtra.goodEpisodeTimes, nextEpisodes) } : {}),
        ...(hasFavorite ? { favorite: nextFavorite } : {}),
        ...(hasTotal && bgmId > 0 ? { episodeTotalMode: 'manual' } : {}),
      })
      if (nextExtraStr.length > MAX_EXTRA_BYTES) {
        return { row: prev, fillDetail: false, orphanedCover: false, error: '鉴赏神回数据过大' }
      }
      sets.push('extra = ?')
      args.push(nextExtraStr)
    }

    if (!sets.length) return { row: prev, fillDetail: false, orphanedCover: false }
    sets.push('updated_at = ?')
    args.push(now)
    db.prepare(`UPDATE tracks SET ${sets.join(', ')} WHERE user_id = ? AND bgm_id = ?`)
      .run(...args, uid, bgmId)
    if (hasCover && prev.cover_mime) coverChange(uid,bgmId,uid,body.cover ? '改用链接或目录封面' : '恢复默认',prev.title_cn || prev.title)
    bumpRev(uid)
    return {
      row: oneStmt.get(uid, bgmId) as TrackRow,
      fillDetail: false,
      orphanedCover: hasCover && !!prev.cover_mime,
    }
  })
  let result: ReturnType<typeof write>
  try { result = write.immediate() } catch (error) {
    if (error instanceof PlaybackProgressError) return c.json({ error: error.message }, error.status)
    throw error
  }
  if (result.error) return c.json({ error: result.error }, 400)

  if (result.orphanedCover) cleanupOrphanedCover(uid, bgmId)
  if (result.fillDetail) fillDetailLater(result.row, local)
  // 播放页拿这个 revision 接着做下一次保存；不带的话同一页第二次保存必然 409
  if (playbackProgress) return c.json({ ...toJson(result.row, chapterIndex(), true, local), revision: currentRev(uid) })
  return c.json(toJson(result.row, chapterIndex(), true, local))
})

function sharedTrackDetail(fields: SharedAnimeFields): SubjectDetail {
  return { name: fields.originalTitle || fields.title, nameCn: fields.title, date: fields.date,
    tags: fields.tags, aliases: fields.aliases, eps: fields.episodes ?? 0, score: 0, cover: '' }
}

// 本地封面按 uid+bgmId 命名，旧图留到主键修改落库后，事务回滚时仍能读原封面。
function linkPrivateTrack(uid: number, customBgmId: number, bgmId: number, detail: SubjectDetail, register?: (current: TrackRow) => void) {
  const now = Date.now()
  const oldCoverPath = coverFilePath(uid, customBgmId)
  const newCoverPath = coverFilePath(uid, bgmId)
  return withCoverFileLocks(uid, [customBgmId, bgmId], async () => {
    const source = oneStmt.get(uid, customBgmId) as TrackRow | undefined
    if (!source) return { kind: 'missing' as const }
    if (oneStmt.get(uid, bgmId)) return { kind: 'duplicate' as const }

    const sourceHasCoverSentinel = source.cover === coverSentinel(customBgmId)
    const sourceHasLocalCover = sourceHasCoverSentinel && !!source.cover_mime
    let localBytes: Buffer | null = null
    if (sourceHasLocalCover) {
      try {
        const bytes = await readFile(oldCoverPath)
        await writeFile(newCoverPath, bytes)
        localBytes = bytes
      } catch (error) {
        localBytes = null
        await unlink(newCoverPath).catch(() => {})
        if (isSharedAnimeId(bgmId)) throw error
      }
    }

    const apply = db.transaction(() => {
      const current = oneStmt.get(uid, customBgmId) as TrackRow | undefined
      if (!current) return { kind: 'missing' as const }
      if (oneStmt.get(uid, bgmId)) return { kind: 'duplicate' as const }
      register?.(current)

      const keepLocalCover = localBytes !== null
        && current.cover === coverSentinel(customBgmId)
        && !!current.cover_mime
      const hasUserCover = !!current.cover && (current.cover !== coverSentinel(customBgmId) || keepLocalCover)
      const title = detail.name.trim() || current.title
      const titleCn = detail.nameCn.trim()
      const airDate = detail.date || current.air_date
      const airWeekday = detail.date ? weekdayFromDate(detail.date) || current.air_weekday : current.air_weekday
      const bgmTotal = isSharedAnimeId(bgmId) ? detail.eps : epsOf(bgmId, detail.eps)
      const totalEpisodes = bgmTotal > 0 ? Math.max(bgmTotal, current.episode) : current.total_episodes
      const nextCover = keepLocalCover
        ? coverSentinel(bgmId)
        : hasUserCover
          ? current.cover
          : detail.cover
      const nextMime = keepLocalCover ? current.cover_mime : ''

      db.prepare(`
        UPDATE tracks
        SET bgm_id = ?,
            title = ?, title_cn = ?,
            cover = ?, cover_mime = ?,
            air_weekday = ?, air_date = ?, score = ?,
            bgm_tags = ?, aliases = ?, total_episodes = ?, updated_at = ?
        WHERE user_id = ? AND bgm_id = ?
      `).run(
        bgmId,
        title,
        titleCn,
        nextCover,
        nextMime,
        airWeekday,
        airDate,
        detail.score > 0 ? detail.score : current.score,
        detail.tags.length ? JSON.stringify(detail.tags) : current.bgm_tags,
        detail.aliases.length ? JSON.stringify(detail.aliases) : current.aliases,
        totalEpisodes,
        now,
        uid,
        customBgmId,
      )
      if (current.cover_mime) {
        coverChange(uid,customBgmId,uid,'关联至 #'+bgmId,current.title_cn || current.title)
        if (keepLocalCover && localBytes) coverChange(uid,bgmId,uid,'关联自 #'+customBgmId,titleCn || title,localBytes)
      }
      if (bgmId > 0 && (detail.name.trim() || titleCn)) saveSearchAddition({
        bgmId,
        name: detail.name.trim(),
        nameCn: titleCn,
        date: detail.date,
        score: detail.score,
      }, now)
      bumpRev(uid)
      return {
        kind: 'ok' as const,
        keepLocalCover,
        row: oneStmt.get(uid, bgmId) as TrackRow,
      }
    })
    let applied: ReturnType<typeof apply>
    try {
      applied = apply.immediate()
    } catch (error) {
      if (localBytes !== null) await unlink(newCoverPath).catch(() => {})
      throw error
    }
    if (applied.kind === 'ok') {
      if (localBytes !== null && !applied.keepLocalCover) await unlink(newCoverPath).catch(() => {})
      if (sourceHasCoverSentinel) await unlink(oldCoverPath).catch(() => {})
    } else if (localBytes !== null) {
      await unlink(newCoverPath).catch(() => {})
    }
    return applied
  })
}

tracks.post('/:customBgmId/backfill', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)

  const customBgmId = Number(c.req.param('customBgmId'))
  if (!isPrivateAnimeId(customBgmId)) return c.json({ error: '这不是待补充的手动条目' }, 400)

  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  const bgmId = Number(body?.bgmId)
  if (!isCatalogAnimeId(bgmId)) return c.json({ error: '作品编号不正确' }, 400)
  if (!oneStmt.get(uid, customBgmId)) return c.json({ error: '自定义条目已经不在手帐里了' }, 404)
  if (oneStmt.get(uid, bgmId)) return c.json({ error: '这部作品已经在手帐里，请先处理重复条目' }, 409)

  let detail: SubjectDetail
  if (isSharedAnimeId(bgmId)) {
    if (body?.expectedOwner !== uid) return c.json({ error: '账号已变化，请重新打开回填' }, 409)
    const shared = findSharedAnime(bgmId)
    if (!shared) return c.json({ error: '没有找到这部作品的公开资料' }, 404)
    detail = sharedTrackDetail(sharedAnimeData(shared))
  } else {
    try {
      detail = await fetchSubjectDetail(bgmId, 8000)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'BGM 详情读取失败'
      return c.json({ error: `BGM 详情没接上：${message}` }, 502)
    }
  }

  try {
    const result = await linkPrivateTrack(uid, customBgmId, bgmId, detail)
    if (result.kind === 'missing') return c.json({ error: '自定义条目已经不在手帐里了' }, 404)
    if (result.kind === 'duplicate') return c.json({ error: '这部作品已经在手帐里，请先处理重复条目' }, 409)
    return c.json(toJson(result.row))
  } catch (error) {
    const message = error instanceof Error ? error.message : '自定义条目回填失败'
    return c.json({ error: `回填没有完成：${message}` }, 500)
  }
})

tracks.post('/:customBgmId/publish', sharedAnimeBodyLimit, async c => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '登录后才能发布资料' }, 401)
  const privateId = Number(c.req.param('customBgmId'))
  if (!isPrivateAnimeId(privateId)) return c.json({ error: '请从待补充的手动条目发布' }, 400)
  const priorPublication = (): TrackRow | undefined => {
    const id = sharedAnimeForTrack(uid, privateId)
    return id === undefined ? undefined : oneStmt.get(uid, id) as TrackRow | undefined
  }
  try {
    const { fields, cover } = await readSharedAnimeSubmission(c.req, uid)
    const source = oneStmt.get(uid, privateId) as TrackRow | undefined
    if (!source) {
      const previous = priorPublication()
      return previous ? c.json(toJson(previous)) : c.json({ error: '自定义条目已经不在手帐里了' }, 404)
    }
    if (subjectTypeOf(parseExtra(source.extra)) !== 'anime') return c.json({ error: '只有番剧可以发布公开资料' }, 400)
    const id = sharedAnimeIdFor(source.id)
    const result = await linkPrivateTrack(uid, privateId, id, sharedTrackDetail(fields), current => {
      if (current.id !== source.id || subjectTypeOf(parseExtra(current.extra)) !== 'anime') throw new SharedAnimeError('手帐条目已变化，请重新打开编辑', 409)
      publishSharedAnime(id, uid, privateId, fields, cover)
    })
    if (result.kind === 'ok') return c.json(toJson(result.row), 201)
    const previous = priorPublication()
    if (previous) return c.json(toJson(previous))
    if (result.kind === 'duplicate') return c.json({ error: '这部作品已经在手帐里' }, 409)
    return c.json({ error: '自定义条目已经不在手帐里了' }, 404)
  } catch (error) {
    if (error instanceof SharedAnimeError) return c.json({ error: error.message, existingId: error.existingId }, error.status)
    console.error('[tracks] 发布公开番剧资料失败', error)
    return c.json({ error: '番剧资料保存失败' }, 500)
  }
})

/** null / '' → null（连载中）；正整数 → 它自己；其余 → undefined（= 不合法） */
function asTotal(v: unknown): number | null | undefined {
  if (v === null || v === '') return null
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

tracks.delete('/:bgmId', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const bgmId = Number(c.req.param('bgmId'))
  if (!Number.isInteger(bgmId) || bgmId === 0) return c.json({ error: 'bgmId 不合法' }, 400)
  const remove = db.transaction(() => {
    const old = oneStmt.get(uid,bgmId) as TrackRow | undefined
    if (old && (old.cover_mime || db.prepare('SELECT 1 FROM cover_events WHERE uid=? AND bid=?').get(uid,bgmId))) {
      coverChange(uid,bgmId,uid,'删除追番',old.title_cn || old.title)
    }
    const result = delStmt.run(uid, bgmId)
    if (result.changes > 0) bumpRev(uid)
  })
  remove.immediate()
  cleanupOrphanedCover(uid, bgmId)
  return c.json({ ok: true })
})

/**
 * 本地图片上传封面。multipart，字段名 `file`。图片直接落 coversDir，DB 只存一个
 * `/api/tracks/<bgmId>/cover-file` 哨兵路径 + cover_mime，真正字节从不进 SQLite。
 */
tracks.post('/:bgmId/cover', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const bgmId = Number(c.req.param('bgmId'))
  if (!Number.isInteger(bgmId) || bgmId === 0) return c.json({ error: 'bgmId 不合法' }, 400)
  if (!oneStmt.get(uid, bgmId)) return c.json({ error: '未追这部番' }, 404)

  const body = await c.req.parseBody().catch(() => null)
  const file = body?.file
  if (!(file instanceof File)) return c.json({ error: '没有收到图片' }, 400)
  if (!COVER_UPLOAD_MIME.has(file.type)) return c.json({ error: '只支持 PNG / JPEG / WebP / GIF' }, 400)
  if (file.size > COVER_IMAGE_MAX_BYTES) return c.json({ error: '图片不能超过 4MB' }, 400)

  const bytes = new Uint8Array(await file.arrayBuffer())
  if (!await validCover(bytes, file.type)) return c.json({ error: '图片损坏或格式不符' }, 400)
  const updated = await withCoverFileLock(uid, bgmId, async () => {
    const current = oneStmt.get(uid, bgmId) as TrackRow | undefined
    if (!current) return undefined
    if (c.req.query('desktopMissingOnly') === '1' && current.cover) return current
    await writeFile(coverFilePath(uid, bgmId), bytes)
    const apply = db.transaction(() => {
      if (!oneStmt.get(uid, bgmId)) return undefined
      db.prepare('UPDATE tracks SET cover = ?, cover_mime = ?, updated_at = ? WHERE user_id = ? AND bgm_id = ?')
        .run(coverSentinel(bgmId), file.type, Date.now(), uid, bgmId)
      coverChange(uid,bgmId,uid,current.cover_mime ? '更换个人封面' : '上传个人封面',current.title_cn || current.title,bytes)
      bumpRev(uid)
      return oneStmt.get(uid, bgmId) as TrackRow
    })
    const row = apply.immediate()
    if (!row) await unlink(coverFilePath(uid, bgmId)).catch(() => {})
    return row
  })
  if (!updated) return c.json({ error: '未追这部番' }, 404)
  return c.json(toJson(updated))
})

/**
 * 只读端点，给在线播放页（xifan.ts / girigiri.ts 的裸 HTML 播放器）用：不追这部番 /
 * 没标过都返回空，不当错误——播放页只是想知道「这集是不是我标过的鉴赏神回」，不是追番详情页。
 */
tracks.get('/:bgmId/chapters', async c => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const id = Number(c.req.param('bgmId'))
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: '条目编号不正确' }, 400)
  const row = oneStmt.get(uid, id) as TrackRow | undefined
  if (!row || subjectTypeOf(parseExtra(row.extra)) !== 'anime') return c.json({ error: '这部番不在你的追番中' }, 404)
  c.header('Cache-Control', 'private, no-store')
  if (isRestrictedIndexedAnime(id) && !canSeeRestrictedCatalog(uid)) return c.json({ error: '没有找到这部作品' }, 404)
  return c.json(episodeDetailsOf(id))
})

const goodEpisodeReceiptStmt = db.prepare('SELECT digest, rejected FROM good_episode_receipts WHERE user_id=? AND bgm_id=? AND batch_id=?')
const saveGoodEpisodeReceiptStmt = db.prepare('INSERT INTO good_episode_receipts (user_id, bgm_id, batch_id, digest, rejected, saved_at) VALUES (?,?,?,?,?,?)')
const pruneGoodEpisodeReceiptsStmt = db.prepare('DELETE FROM good_episode_receipts WHERE saved_at < ?')
const readGoodEpisodeReceipt = (uid: number, bgmId: number, batchId: string) =>
  goodEpisodeReceiptStmt.get(uid, bgmId, batchId) as { digest: string; rejected: string } | undefined

tracks.get('/:bgmId/good-episodes', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const ownerId = c.req.query('ownerId')
  if (ownerId !== undefined && Number(ownerId) !== uid) return c.json({ error: '账号已变化，请重新打开这页' }, 409)
  const bgmId = Number(c.req.param('bgmId'))
  if (!Number.isInteger(bgmId) || bgmId === 0) return c.json({ error: 'bgmId 不合法' }, 400)
  c.header('Cache-Control', 'no-store')
  const row = oneStmt.get(uid, bgmId) as TrackRow | undefined
  const marks = row ? readGoodEpisodes(parseExtra(row.extra)) : { goodEpisodes: [], goodEpisodeNotes: {} }
  const batchId = c.req.query('batchId')
  if (batchId === undefined) return c.json(marks)
  if (!isGoodEpisodeBatchId(batchId)) return c.json({ error: '保存编号不正确' }, 400)
  const receipt = readGoodEpisodeReceipt(uid, bgmId, batchId)
  return c.json({ marks, rejected: receipt ? JSON.parse(receipt.rejected) as GoodEpisodeReceipt['rejected'] : null })
})

tracks.patch('/:bgmId/good-episodes', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const bgmId = Number(c.req.param('bgmId'))
  if (!Number.isSafeInteger(bgmId) || bgmId === 0) return c.json({ error: 'bgmId 不合法' }, 400)

  const body: unknown = await c.req.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: '鉴赏神回请求格式不正确' }, 400)
  const { ownerId, edit, batchId, edits: rawEdits } = body as Record<string, unknown>
  const batched = batchId !== undefined || rawEdits !== undefined
  if (!Number.isSafeInteger(ownerId)) return c.json({ error: '鉴赏神回请求格式不正确' }, 400)
  if (ownerId !== uid) return c.json({ error: '账号已变化，请重新打开这页' }, 409)
  const batch = batched ? parseGoodEpisodeBatch(batchId, rawEdits) : null
  const single = batched ? null : parseGoodEpisodeEdit(edit)
  const edits = batch?.edits ?? (single ? [single] : null)
  if (!edits) return c.json({ error: '鉴赏神回请求格式不正确' }, 400)
  const id = batch?.id
  const digest = id ? createHash('sha256').update(JSON.stringify(edits)).digest('hex') : ''
  c.header('Cache-Control', 'no-store')

  const result = db.transaction(() => {
    const row = oneStmt.get(uid, bgmId) as TrackRow | undefined
    const extra = row ? parseExtra(row.extra) : {}
    const previous = readGoodEpisodes(extra)
    const receipt = id ? readGoodEpisodeReceipt(uid, bgmId, id) : undefined
    if (receipt) {
      if (receipt.digest !== digest) return { kind: 'conflict' } as const
      return { kind: 'saved', marks: previous, rejected: JSON.parse(receipt.rejected) as GoodEpisodeReceipt['rejected'], row } as const
    }
    if (!row) return { kind: 'missing' } as const
    // 同一个写事务里按点击顺序合入差量，并留下批次回执。重送已提交的批次只读取当前标记。
    let marks = previous
    let encoded = row.extra
    const rejected: GoodEpisodeReceipt['rejected'] = []
    for (const [index, edit] of edits.entries()) {
      if (edit.kind === 'mark-range' && edit.end > goodEpisodeLimit(row.total_episodes, row.episode, marks.goodEpisodes)) {
        rejected.push({ index, reason: '所选区间超出了可标记集数' })
        continue
      }
      if (edit.kind === 'set-mark' && edit.protectNote && marks.goodEpisodeTimes?.[edit.episode]) {
        rejected.push({ index, reason: '这集已有时间段，确认后才能取消点亮' })
        continue
      }
      if (edit.kind === 'set-mark' && edit.protectNote && marks.goodEpisodeNotes[edit.episode]) {
        rejected.push({ index, reason: '这集已有备注，确认后才能取消点亮' })
        continue
      }
      const next = applyGoodEpisodeEdit(marks, edit)
      if (next === marks) {
        if (edit.kind === 'time') rejected.push({ index, reason: '时间段已变更或重复，请核对后再保存' })
        continue
      }
      const candidate = JSON.stringify({ ...extra, ...next, goodEpisodeTimes: next.goodEpisodeTimes })
      if (candidate.length > MAX_EXTRA_BYTES) {
        rejected.push({ index, reason: '鉴赏神回数据过大' })
        continue
      }
      marks = next
      encoded = candidate
    }
    const updatedAt = Date.now()
    if (id) {
      pruneGoodEpisodeReceiptsStmt.run(updatedAt - GOOD_EPISODE_RECEIPT_TTL_MS)
      saveGoodEpisodeReceiptStmt.run(uid, bgmId, id, digest, JSON.stringify(rejected), updatedAt)
    }
    if (encoded === row.extra) return { kind: 'saved', marks, rejected, row } as const
    updateExtraStmt.run(encoded, updatedAt, uid, bgmId)
    bumpRev(uid)
    return { kind: 'saved', marks, rejected, row: { ...row, extra: encoded, updated_at: updatedAt } } as const
  }).immediate()

  if (result.kind === 'missing') return c.json({ error: '这部番已不在手帐里' }, 404)
  if (result.kind === 'conflict') return c.json({ error: '保存编号已用于其他改动' }, 409)
  if (id) return c.json({ marks: result.marks, rejected: result.rejected } satisfies GoodEpisodeReceipt)
  if (result.rejected.length) return c.json({ error: result.rejected[0].reason }, 400)
  return result.row ? c.json(toJson(result.row)) : c.json({ error: '这部番已不在手帐里' }, 404)
})

/** 本地上传封面的读取端。要登录、且只能读自己那份 —— uid 从会话拿，不信路径。 */
tracks.get('/:bgmId/cover-file', async (c) => {
  const uid = await requireUid(c)
  if (!uid) return c.json({ error: '未登录' }, 401)
  const bgmId = Number(c.req.param('bgmId'))
  if (!Number.isInteger(bgmId)) return c.json({ error: 'bgmId 不合法' }, 400)
  const row = oneStmt.get(uid, bgmId) as TrackRow | undefined
  if (!row || !row.cover_mime) return c.json({ error: '没有本地封面' }, 404)
  try {
    const bytes = await readFile(coverFilePath(uid, bgmId))
    const served = wantsOriginalCover(c) ? { mime: row.cover_mime, bytes } : await getDerivedCoverThumb(bytes, row.cover_mime)
    c.header('Vary', 'Accept')
    c.header('Content-Type', served.mime)
    const versioned = /^[a-f0-9]{32}$/.test(row.cover_revision) && c.req.query('v') === `${uid}-${row.cover_revision}`
    c.header('Cache-Control', versioned ? 'private, max-age=604800, immutable' : 'private, no-store')
    return c.body(new Uint8Array(served.bytes))
  } catch {
    return c.json({ error: '封面文件丢失' }, 404)
  }
})

// ── app 同步──────────────────────────────────

const SYNC_SCHEMA = 2

function syncExtra(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function syncStatus(status: unknown, extra: Record<string, unknown>): Status | null {
  if (status === 'plan' && extra.appStatus === 'considering') return 'considering'
  return STATUSES.includes(status as Status) ? status as Status : null
}

function syncCover(value: unknown): string {
  if (typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    if (/^\/api\/tracks\/-?[1-9]\d*\/cover-file$/.test(url.pathname)) return ''
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? value : ''
  } catch { return '' }
}

function statusCounts(uid: number): Record<Status, number> {
  const counts: Record<Status, number> = { watching: 0, plan: 0, considering: 0, done: 0 }
  for (const row of listByInsertStmt.all(uid) as TrackRow[]) {
    if (STATUSES.includes(row.status as Status)) counts[row.status as Status]++
  }
  return counts
}

tracks.get('/sync', async (c) => {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  c.header('Cache-Control', 'no-store')
  const desktop = c.req.query('desktop') === '1'
  const viewRev = currentViewRev(session.uid)
  const identity = { syncSchema: SYNC_SCHEMA, accountId: session.uid, username: session.username }
  if (desktop && c.req.query('rev') === String(playbackSyncRevision(session.uid)) && c.req.query('viewRev') === String(viewRev)) {
    return c.json({ ...identity, desktopSchema: 1, unchanged: true })
  }
  const snapshot = readSyncSnapshot.immediate(session.uid)
  fillCalendarMetadataLater(session.uid)
  return c.json({
    ...snapshot,
    count: snapshot.data.length,
    ...identity,
    ...(desktop ? { ...readDesktopLibrary(session.uid), viewRev, desktopSchema: 1, desktopCoverChanges: true } : {}),
    statusCounts: statusCounts(session.uid),
  })
})

async function syncTracks(c: Context): Promise<Response> {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  const uid = session.uid
  const patch = c.req.method === 'PATCH'

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const desktop = patch && body.desktopSchema === 1
  if (!desktop && desktopLibraryEnabled(uid)) return c.json({ error: '此账号已启用自动同步，请更新桌面应用' }, 409)
  const batch = typeof body.batchId === 'string' && desktopKey.test(body.batchId) ? body.batchId : ''
  const privateChanges = desktop ? parsePrivateLibrary(body.privateChanges) : []
  if (!privateChanges || (desktop && !batch)) return c.json({ error: '桌面同步批次不正确' }, 400)
  const digest = desktop ? createHash('sha256').update(JSON.stringify(body)).digest('hex') : ''
  const list = body.data
  if (!Array.isArray(list)) return c.json({ error: 'data 必须是数组' }, 400)
  if (list.length > MAX_TRACKS) return c.json({ error: `一次最多同步 ${MAX_TRACKS} 条` }, 400)
  if (patch && body.accountId !== uid) return c.json({ error: '同步账号已变化，请重新读取网页版' }, 403)
  if (patch && (typeof body.baseRev !== 'number' || !Number.isSafeInteger(body.baseRev) || body.baseRev < 0)) {
    return c.json({ error: '追番同步版本不正确' }, 400)
  }
  const deletes = new Set<number>()
  const playbackChanges = patch && body.playbackChanges !== undefined
    ? parsePlaybackBindings(body.playbackChanges, MAX_TRACKS * 2)
    : []
  if (!playbackChanges) return c.json({ error: '播放片源同步格式不正确' }, 400)
  if (patch) {
    if (!Array.isArray(body.deletedIds) || body.deletedIds.length > MAX_TRACKS) return c.json({ error: '同步删除列表不正确' }, 400)
    for (const id of body.deletedIds) {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id === 0 || deletes.has(id)) return c.json({ error: '同步删除列表包含无效编号' }, 400)
      deletes.add(id)
    }
  }

  // 先全部校验、再落库：一条不合法就整批拒绝，不留半套数据
  const incoming = new Map<number, Record<string, unknown>>()
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return c.json({ error: '记录格式不对' }, 400)
    const t = raw as Record<string, unknown>
    const id = Number(t.bgmId)
    // 负数 id 是 app 的**手动条目**（BGM 还没有的未播出续季），必须放行；0 才是非法
    if (!Number.isSafeInteger(id) || id === 0) return c.json({ error: `bgmId 不合法：${String(t.bgmId)}` }, 400)
    if (incoming.has(id)) return c.json({ error: `bgmId 重复：${id}` }, 400)
    if (deletes.has(id)) return c.json({ error: `同一条目不能同时更新和删除：${id}` }, 400)
    if (t.extra !== undefined && JSON.stringify(t.extra ?? {}).length > MAX_EXTRA_BYTES) {
      return c.json({ error: `条目 ${id} 的 extra 过大` }, 400)
    }
    const extra = syncExtra(t.extra)
    if (desktop && t.replaceCover === true && (typeof t.cover !== 'string' || (t.cover !== '' && !syncCover(t.cover)))) {
      return c.json({ error: `条目 ${id} 的替换封面格式不正确` }, 400)
    }
    const needsStatus = !patch || 'status' in t
    const status = needsStatus ? syncStatus(t.status, extra) : null
    if (needsStatus && !status) return c.json({ error: `条目 ${id} 的 status 不受支持：${String(t.status)}` }, 400)
    incoming.set(id, { ...t, ...(status ? { status } : {}), ...('extra' in t ? { extra } : {}) })
  }

  const now = Date.now()
  const orphaned: number[] = []
  const apply = db.transaction(() => {
    orphaned.length = 0 // 事务体可能被重入，别把上一趟的账带进来
    // baseRev 比对必须在拿到写锁后发生。否则比对与真正覆盖之间穿插一个网页 PUT，
    // 旧整包仍会通过检查并静默抹掉刚写入的数据。
    const rev = playbackSyncRevision(uid)
    const existing = new Map((listByInsertStmt.all(uid) as TrackRow[]).map((r) => [r.bgm_id, r]))
    if (desktop) {
      const receipt = checkDesktopReceipt(uid, batch, digest)
      if (receipt === 'match') return { conflict: false as const, rev, count: existing.size }
      if (receipt === 'different') return { invalidBatch: true } as const
    }
    if ((patch || body.force !== true) && Number(body.baseRev) !== rev) {
      return { conflict: true as const, rev, serverCount: existing.size, error: '服务器上有你还没拉取过的改动' }
    }
    // 旧客户端只会发送整包，遗漏条目可能是从未拉取过。拒绝整包写入，避免旧版的强制上传误删。
    if (!patch && [...existing.keys()].some(id => !incoming.has(id))) {
      return { conflict: true as const, rev, serverCount: existing.size, error: '网页版有未包含的追番，请先拉取后再上传' }
    }

    for (const [id, t] of incoming) {
      const previous = existing.get(id)
      if (!previous) {
        if (!('status' in t)) return { invalidNew: id } as const
        if (sharedAnimeForTrack(uid, id) !== undefined) {
          return { conflict: true as const, rev, serverCount: existing.size, error: '网页上的追番已关联公开资料，请拉取后再上传' }
        }
        continue
      }
      const old = parseExtra(previous.extra)
      const totalChanged = id > 0 && 'totalEpisodes' in t && (asTotal(t.totalEpisodes) ?? null) !== previous.total_episodes
      const renamed = ('title' in t && t.title !== previous.title) || ('titleCn' in t && t.titleCn !== previous.title_cn)
      const changedCover = (t.replaceCover === true || !!syncCover(t.cover)) && syncCover(t.cover) !== previous.cover
      if (!totalChanged && !renamed && !changedCover && !('extra' in t)) continue
      // 网页扩展值可能早于桌面支持。只更新上传明确带来的键，并保留网页版的集数来源。
      const extra = { ...old, ...syncExtra(t.extra) }
      extra.catalogTitle = renamed ? false : old.catalogTitle
      extra.catalogCover = changedCover ? false : old.catalogCover
      extra.detailChecked = old.detailChecked
      if (totalChanged) extra.episodeTotalMode = 'manual'
      else if ('episodeTotalMode' in old) extra.episodeTotalMode = old.episodeTotalMode
      if (JSON.stringify(extra).length > MAX_EXTRA_BYTES) return { invalidExtra: id } as const
      t.extra = extra
    }

    for (const [id, t] of incoming) {
      // 客户端时钟可能不准；未来的时间会让这条永远排在列表最前，夹到 now 为止
      const ts = Number(t.updatedAt)
      const updatedAt = Number.isFinite(ts) && ts > 0 ? Math.min(ts, now) : now
      const incomingWeekday = Number(t.airWeekday)
      const validIncomingWeekday = Number.isInteger(incomingWeekday)
        && incomingWeekday >= 1 && incomingWeekday <= 7
        ? incomingWeekday
        : 0
      const incomingAirDate = String(t.airDate ?? '')
      const resolvedWeekday = validIncomingWeekday
        || weekdayFromDate(incomingAirDate)

      if (!existing.has(id)) {
        insertStmt.run({
          user_id: uid,
          bgm_id: id,
          status: STATUSES.includes(t.status as Status) ? (t.status as Status) : 'watching',
          episode: Number(t.episode) || 0,
          total_episodes: asTotal(t.totalEpisodes) ?? null,
          title: String(t.title ?? ''),
          title_cn: String(t.titleCn ?? ''),
          cover: syncCover(t.cover),
          air_weekday: resolvedWeekday,
          air_date: incomingAirDate,
          score: Number(t.score) || 0,
          bgm_tags: JSON.stringify(Array.isArray(t.bgmTags) ? t.bgmTags : []),
          user_tags: JSON.stringify(Array.isArray(t.userTags) ? t.userTags : []),
          aliases: JSON.stringify(Array.isArray(t.aliases) ? t.aliases : []),
          extra: JSON.stringify(t.extra ?? {}),
          observe_count: asObserve(t.observeCount, t.extra),
          updated_at: updatedAt,
        })
        continue
      }

      // 已存在 —— 只写 app 明确给了的字段（没给的保持沉默，如网页记的 airWeekday / score）
      const sets: string[] = []
      const args: unknown[] = []
      const put = (col: string, v: unknown): void => {
        sets.push(`${col} = ?`)
        args.push(v)
      }
      if ('status' in t) put('status', t.status)
      if ('episode' in t) put('episode', Number(t.episode) || 0)
      if ('totalEpisodes' in t) put('total_episodes', asTotal(t.totalEpisodes) ?? null)
      if ('title' in t) put('title', String(t.title ?? ''))
      if ('titleCn' in t) put('title_cn', String(t.titleCn ?? ''))
      const nextCover = syncCover(t.cover)
      if (desktop && t.replaceCover === true) {
        put('cover', nextCover)
        put('cover_mime', '')
        const old = existing.get(id)
        if (old?.cover_mime) {
          coverChange(uid,id,uid,'同步移除个人封面',old.title_cn || old.title)
          orphaned.push(id)
        }
      } else if (nextCover && !existing.get(id)?.cover_mime) put('cover', nextCover)
      // 0 / 缺失代表 app 不知道，不得把服务器从周历得到的正确信息抹掉。
      if (validIncomingWeekday) put('air_weekday', validIncomingWeekday)
      else if (existing.get(id)?.air_weekday === 0 && resolvedWeekday) put('air_weekday', resolvedWeekday)
      if ('airDate' in t && incomingAirDate) put('air_date', incomingAirDate)
      if ('score' in t) put('score', Number(t.score) || 0)
      if (Array.isArray(t.bgmTags)) put('bgm_tags', JSON.stringify(t.bgmTags))
      if (Array.isArray(t.userTags)) put('user_tags', JSON.stringify(t.userTags))
      if (Array.isArray(t.aliases)) put('aliases', JSON.stringify(t.aliases))
      if ('extra' in t) put('extra', JSON.stringify(t.extra ?? {}))
      if ('observeCount' in t || hasLegacyObserve(t.extra)) put('observe_count', asObserve(t.observeCount, t.extra))
      put('updated_at', updatedAt)
      db.prepare(`UPDATE tracks SET ${sets.join(', ')} WHERE user_id = ? AND bgm_id = ?`).run(...args, uid, id)
    }

    let count = existing.size
    for (const id of incoming.keys()) if (!existing.has(id)) count++
    for (const id of deletes) {
      if (!existing.has(id)) continue
      const old = existing.get(id)!
      if (old.cover_mime || db.prepare('SELECT 1 FROM cover_events WHERE uid=? AND bid=?').get(uid,id)) {
        coverChange(uid,id,uid,'同步删除追番',old.title_cn || old.title)
      }
      delStmt.run(uid, id)
      count--
      if (existing.get(id)?.cover_mime) orphaned.push(id)
    }

    if (desktop) saveDesktopLibrary(uid, batch, digest, privateChanges)
    if (incoming.size || count !== existing.size || privateChanges.length || desktop) bumpRev(uid)
    if (playbackChanges.length) writePlaybackBindings(uid, playbackChanges)
    return { conflict: false as const, rev: playbackSyncRevision(uid), count }
  })
  const result = apply.immediate()

  if ('invalidBatch' in result) return c.json({ error: '桌面同步批次已经用于其他改动' }, 400)
  if ('invalidExtra' in result) return c.json({ error: `条目 ${result.invalidExtra} 的 extra 过大` }, 400)
  if ('invalidNew' in result) return c.json({ error: `新条目 ${result.invalidNew} 缺少状态` }, 400)
  if (result.conflict) {
    return c.json(
      {
        error: result.error,
        rev: result.rev,
        conflict: true,
        serverCount: result.serverCount,
        syncSchema: SYNC_SCHEMA,
        accountId: uid,
        username: session.username,
      },
      409,
    )
  }

  // 事务已提交，这批本地封面确定没人再引用了 —— 现在删文件才是安全的（删失败不影响这次同步）。
  for (const id of orphaned) cleanupOrphanedCover(uid, id)

  // 用户数据和 rev 已经原子提交；周历只在响应关键路径之外补空字段，并按用户单飞去重。
  fillCalendarMetadataLater(uid)
  return c.json({
    rev: result.rev,
    ...(desktop ? { desktopSchema: 1, batchId: batch } : {}),
    count: result.count,
    syncSchema: SYNC_SCHEMA,
    accountId: uid,
    username: session.username,
    statusCounts: statusCounts(uid),
  })
}

tracks.post('/sync', syncTracks)
tracks.patch('/sync', bodyLimit({ maxSize: DESKTOP_BATCH_MAX_BYTES }), syncTracks)

tracks.get('/desktop-image/:name', async c => {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  const name = c.req.param('name')
  const bytes = DESKTOP_IMAGE_NAME.test(name) ? readDesktopImage(session.uid, name) : undefined
  if (!bytes) return c.json({ error: '妙语库图片不存在' }, 404)
  c.header('Cache-Control', 'no-store')
  return c.body(new Uint8Array(bytes), 200, { 'Content-Type': 'application/octet-stream' })
})

tracks.put('/desktop-image/:name', bodyLimit({ maxSize: DESKTOP_IMAGE_MAX_BYTES }), async c => {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  const name = c.req.param('name')
  if (!DESKTOP_IMAGE_NAME.test(name) || !writeDesktopImage(session.uid, name, Buffer.from(await c.req.arrayBuffer()))) {
    return c.json({ error: '妙语库图片校验失败' }, 400)
  }
  return c.json({ saved: true })
})

// 备份导入导出（backup.ts）复用这里的封面锁 / rev / 归一化 —— 只暴露它需要的这几样，
// 逻辑仍然只在本文件维护。
export const trackInternals = {
  STATUSES,
  MAX_TRACKS,
  MAX_EXTRA_BYTES,
  COVER_UPLOAD_MAX_BYTES: COVER_IMAGE_MAX_BYTES,
  COVER_UPLOAD_MIME,
  coverFilePath,
  coverSentinel,
  withCoverFileLocks,
  bumpRev,
  toJson: (row: TrackRow) => toJson(row, null, false),
  displayedCover: (row: TrackRow) => {
    const visible = toJson(row)
    return String(visible.cover || visible.publicCover || '')
  },
  parseExtra,
  listByInsertStmt,
  insertStmt,
  weekdayFromDate,
  fillCalendarMetadataLater,
  statusCounts,
}
export type { TrackRow }

export default tracks
