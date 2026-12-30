import { coverChange } from '../cover-journal'
import { validCover } from './cover-validation'
import { tally } from '../operation-history'
import { backfillCode, coverFailureDelayMs, pausesCover, prepareCoverHistory, recordFailure, recordFollowup } from '../backfill-diagnostics'
import type { BackfillStage, Operations } from '../../shared/operations'
import { ARCHIVE_START } from '../../shared/archive-id'
import { matchesPlanning } from '../../shared/catalog-planning'
import type { CatalogPosition } from '../../shared/catalog-position'
import { isSharedAnimeId } from '../../shared/shared-anime'
// 全部番剧：把离线索引整张表做成可浏览的目录，外加一个慢慢补封面的后台任务。
//
// 离线档里没有封面字段，补图要先查 BGM 条目，图片缓存未命中时再请求图床
// - 浏览目录**从不**触发 BGM 请求，没补到封面的卡片就画纸片占位
// - 受限、归档保护和使用管理员封面的条目不补；恢复默认后沿用原检查时间
// - 条目和图片各自限速，两部之间隔 BACKFILL_GAP_MS，遇到 429 / 队列冷却当天就停
// - 结果存 web.db：索引每周整库重建，封面不跟着丢；未查过的条目优先于到期复查
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { lookup as lookupAddress } from 'node:dns'
import { join } from 'node:path'
import { Agent, fetch as undiciFetch } from 'undici'
import '../secrets'
import { db } from '../db'
import { isAdminUid } from '../admin'
import { recordAdminAction } from '../admin-audit'
import { commitCatalogFile } from '../catalog-file'
import { dataDir } from '../data-dir'
import { compareMetric, metric, type AnimeOrder } from '../../shared/anime-order'
import { getBgmCover, noteMetadataRateLimit, scheduleBgmMetadataRequest } from './cover-proxy'
import { noteBgmRequest } from './bgm-health'
import { publicAddress } from '../agent/external-runtime'
import { allSharedAnime, findSharedAnime, searchSharedAnime, sharedAnimeCoverUrl, sharedAnimeVersion, type SharedAnimeRow } from '../shared-anime'
import { bgmDisplayPath, COVER_IMAGE_MAX_BYTES, COVER_IMAGE_TYPES, sniffCoverMime } from '../../shared/cover-image'
import { openOfflineIndex, searchAnime } from './anime-index'
import { offlineAnimeColumns, publicAnimeCondition } from './anime-search'
import { externalEpisodeTotals } from './external-watch'

// 实测口径：约 3 万部 × 2 次请求（条目 + 图片），8 秒一部约 2.8 天补完，远低于 BGM 对单 IP 的容忍度
const BACKFILL_GAP_MS = 8_000
const COVER_PATH_RE = /^\/pic\//
// 评分人数门槛：索引里一两个人打出 10 分的番有上百部（多是未播企划和 R18），不设门槛它们就占满第一屏。
// 不够人数的照样列出，只是排在够人数的后面
const MIN_VOTES = 50
const DAY = 86_400_000
const COVER_DAILY_LIMIT = Number(process.env.CATALOG_COVER_DAILY_LIMIT ?? 0)
const BEIJING_OFFSET = 8 * 60 * 60 * 1000

if (!Number.isSafeInteger(COVER_DAILY_LIMIT) || COVER_DAILY_LIMIT < 0) {
  throw new Error('CATALOG_COVER_DAILY_LIMIT 必须是非负整数，0 表示不限制')
}

db.exec(`
  CREATE TABLE IF NOT EXISTS anime_cover (
    bgm_id     INTEGER PRIMARY KEY,
    path       TEXT NOT NULL DEFAULT '',
    status     TEXT NOT NULL CHECK (status IN ('ok', 'none', 'error')),
    checked_at INTEGER NOT NULL
  );
`)

// 管理员手改的卡片信息。NULL / 空 cover_mime 且空 cover_url = 这一项没改，沿用索引和后台补的封面。
// 上传的封面字节在 catalogCoversDir/<bgm_id>，这张表的 cover_mime 是另一半凭据：两半在每条写路径上同进同退。
// cover_url 是历史：曾经直接存网图地址交给浏览器加载，现在填网图会在保存时下载成 cover_mime + 文件，
// 这一列只剩旧数据还在读，新写入一律置空
db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_override (
    bgm_id     INTEGER PRIMARY KEY,
    name_cn    TEXT,
    tags       TEXT,
    cover_mime TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL  -- 封面最后一次换图的时间，也是封面地址里的 ?v=；只改文字不动它，免得浏览器白白重下封面
  );
`)
if (!(db.prepare('PRAGMA table_info(catalog_override)').all() as { name: string }[]).some((c) => c.name === 'cover_url')) {
  db.exec("ALTER TABLE catalog_override ADD COLUMN cover_url TEXT NOT NULL DEFAULT ''")
}
export const catalogCoversDir = join(dataDir, 'catalog-covers')
db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_cover_updates (
    day INTEGER NOT NULL,
    admin_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bgm_id INTEGER NOT NULL,
    PRIMARY KEY (day, admin_id, bgm_id)
  );
`)
mkdirSync(catalogCoversDir, { recursive: true })

// 从浏览器开发者工具里复制的地址，中间会被省略成「…」，这种地址在哪都打不开。
// 旧数据里已经存了几条，读出来时当作没填，卡片回到默认封面而不是裂图
const isTruncatedUrl = (url: string): boolean => url.includes('…') || /%E2%80%A6/i.test(url)

interface OverrideRow { name_cn: string | null; tags: string | null; cover_mime: string; cover_url: string; updated_at: number }
const overrideRow = db.prepare<[number], OverrideRow>('SELECT name_cn, tags, cover_mime, cover_url, updated_at FROM catalog_override WHERE bgm_id = ?')

const coverRow = db.prepare('SELECT path FROM anime_cover WHERE bgm_id = ? AND status = \'ok\'')
const saveCover = db.prepare(`
  INSERT INTO anime_cover (bgm_id, path, status, checked_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(bgm_id) DO UPDATE SET path = excluded.path, status = excluded.status, checked_at = excluded.checked_at
`)
const countDone = db.prepare('SELECT COUNT(*) AS n FROM anime_cover WHERE status = \'ok\'')
const defaultCoverIds = db.prepare<[], { bgm_id: number }>("SELECT bgm_id FROM anime_cover WHERE status = 'ok' AND path <> ''")
const sharedCoverIds = db.prepare<[], { bgm_id: number }>('SELECT bgm_id FROM shared_anime_covers')
const overrideCovers = db.prepare<[], { bgm_id: number; cover_mime: string; cover_url: string }>(
  "SELECT bgm_id, cover_mime, cover_url FROM catalog_override WHERE cover_mime <> '' OR cover_url <> ''",
)
const legacyCoverUrl = (url: string): string => isTruncatedUrl(url) ? '' : url

export function hasCatalogCoverOverride(ov: Pick<OverrideRow, 'cover_mime' | 'cover_url'> | undefined): boolean {
  return !!ov && !!(ov.cover_mime || legacyCoverUrl(ov.cover_url))
}

function manualCoverIds() {
  return new Set(overrideCovers.all().filter(hasCatalogCoverOverride).map(row => row.bgm_id))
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
  // 只回给管理员：哪几项被手改过，编辑弹窗据此显示「恢复默认」
  edited?: { nameCn: boolean; tags: boolean; cover: boolean }
}

export type CatalogSort = AnimeOrder

// 来源：https://github.com/bangumi/common/blob/master/subject_relations.yml 的动画关系；故事关系不等于推荐观看顺序
const RELATIONS: Readonly<Record<number, string>> = { 1: '改编', 2: '前传', 3: '续集', 4: '总集篇', 5: '全集', 6: '番外篇', 7: '角色出演', 8: '相同世界观', 9: '不同世界观', 10: '不同演绎', 11: '衍生', 12: '主线故事', 14: '联动', 99: '其他关联' }

export function relatedCatalog(id: number, adult: boolean): { ready: boolean; source: CatalogItem; items: (CatalogItem & { relation: string })[]; truncated: boolean } | null {
  const h = openOfflineIndex()
  if (!h || !hasAnimeTable()) return null
  const shown = adult ? '1' : visibleSql()
  const one = h.prepare(`SELECT ${colsSql()} FROM anime WHERE bgm_id = ? AND ${shown}`)
  const source = one.get(id) as IndexRow | undefined
  if (!source) return null
  const ready = !!h.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='anime_relation'").get()
  if (!ready) return { ready: false, source: toItem(source, false), items: [], truncated: false }
  const relations = h.prepare(`SELECT relation_type, related_subject_id FROM anime_relation
    WHERE subject_id = ? AND related_subject_id != subject_id AND related_subject_id IN (SELECT bgm_id FROM anime WHERE ${shown})
    GROUP BY relation_type, related_subject_id ORDER BY relation_type, MIN(sort), related_subject_id LIMIT 201`).all(id) as { relation_type: number; related_subject_id: number }[]
  const items = relations.slice(0, 200).flatMap(relation => {
    const row = one.get(relation.related_subject_id) as IndexRow | undefined
    return row ? [{ ...toItem(row, false), relation: RELATIONS[relation.relation_type] ?? '其他关联' }] : []
  })
  return { ready: true, source: toItem(source, false), items, truncated: relations.length > 200 }
}

interface IndexRow { votes: number; bgm_id: number; name: string; name_cn: string; date: string; score: number; eps?: number; tags: string; adult: number }

function parseTags(raw: string, max: number): string[] {
  try { return (JSON.parse(raw) as unknown[]).filter((t): t is string => typeof t === 'string').slice(0, max) } catch { return [] }
}

function catalogCover(row: IndexRow, ov: OverrideRow | undefined, fallback: () => string): string {
  return ov && hasCatalogCoverOverride(ov)
    ? `/api/catalog/${row.bgm_id}/cover-file?v=${ov.updated_at}${row.adult ? '-2' : ''}`
    : row.adult ? '' : fallback()
}

// 版本与公共写入同事务提交，恢复默认、服务重启也不会误用旧快照；不改变桌面同步的写版本
db.exec('CREATE INDEX IF NOT EXISTS tracks_by_anime ON tracks(bgm_id,user_id)')
for (const table of ['catalog_override', 'anime_cover']) {
  for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
    const guard = table === 'anime_cover' && op === 'UPDATE' ? 'WHEN OLD.path != NEW.path OR OLD.status != NEW.status' : ''
    db.exec(`CREATE TRIGGER IF NOT EXISTS tracks_view_${table}_${op} AFTER ${op} ON ${table} ${guard}
      BEGIN
        UPDATE users SET tracks_view_rev = tracks_view_rev + 1 WHERE id IN
          (SELECT user_id FROM tracks WHERE bgm_id = ${op === 'DELETE' ? 'OLD' : 'NEW'}.bgm_id);
      END`)
  }
}

type TrackIndexRow = IndexRow & { aliases: string | null }
export type TrackCatalog = TrackIndexRow & {
  override?: OverrideRow
  defaultCover: string
  cover: string
  coverChecked: boolean
}
const trackRows = new WeakMap<object, Map<number, TrackIndexRow>>()
const trackPublic = db.prepare<[string], OverrideRow & { id: number; path: string; status: string }>(`
  SELECT j.value AS id, o.*, c.path, c.status FROM json_each(?) j
  LEFT JOIN catalog_override o ON o.bgm_id=j.value LEFT JOIN anime_cover c ON c.bgm_id=j.value`)

// 仅缓存只读索引，换库自动淘汰；可编辑资料每份快照一次批量读取，标签不走卡片截断
export function trackCatalog(ids: number[], h = openOfflineIndex()): Map<number, TrackCatalog> {
  const result = new Map<number, TrackCatalog>()
  if (!h || !ids.length) return result
  const cols = offlineAnimeColumns(h)
  if (!cols.has('bgm_id')) return result
  let cache = trackRows.get(h)
  if (!cache) trackRows.set(h, cache = new Map())
  const missing = ids.filter(id => !cache.has(id))
  if (missing.length) {
    const fields = ['name','name_cn','date','score','votes','eps','tags','aliases']
      .map(key => cols.has(key) ? key : `NULL AS ${key}`)
    const rows = h.prepare<[string], TrackIndexRow>(`SELECT bgm_id,${fields.join(',')}, NOT (${publicAnimeCondition(h)}) AS adult
      FROM anime WHERE bgm_id IN (SELECT value FROM json_each(?))`)
    for (const row of rows.iterate(JSON.stringify(missing))) cache.set(row.bgm_id, row)
  }
  for (const ov of trackPublic.iterate(JSON.stringify(ids))) {
    const row = cache.get(ov.id)
    if (!row) continue
    const override = ov.updated_at == null ? undefined : ov
    const defaultCover = ov.status === 'ok' ? ov.path : ''
    result.set(ov.id, { ...row, override, defaultCover, cover: catalogCover(row, override, () => defaultCover),
      coverChecked: ov.status === 'none' || ov.status === 'ok' })
  }
  return result
}

function toItem(row: IndexRow, admin: boolean): CatalogItem {
  const ov = overrideRow.get(row.bgm_id)
  // 受限条目的归档标签不展示，后台也不补它们的封面
  const tags = ov?.tags != null ? parseTags(ov.tags, MAX_TAGS) : row.adult ? [] : parseTags(row.tags, 6)
  const cover = catalogCover(row, ov, () => (coverRow.get(row.bgm_id) as { path: string } | undefined)?.path ?? '')
  const eps = externalEpisodeTotals().get(row.bgm_id) ?? (Number(row.eps) || 0)
  const item: CatalogItem = { bgmId: row.bgm_id, name: row.name, nameCn: ov?.name_cn ?? row.name_cn, date: row.date, score: row.score, votes: row.votes, eps, tags, cover }
  if (row.adult) item.downloadBlocked = true
  if (admin) item.edited = { nameCn: ov?.name_cn != null, tags: ov?.tags != null, cover: hasCatalogCoverOverride(ov) }
  return item
}

function toSharedItem(row: SharedAnimeRow, viewerId?: number, admin = false): CatalogItem {
  return { bgmId: row.bgm_id, name: row.name || row.name_cn, nameCn: row.name_cn, date: row.date, score: 0,
    eps: row.eps ?? 0, tags: parseTags(row.tags, 12), cover: sharedAnimeCoverUrl(row.bgm_id),
    shared: { canEdit: admin || (viewerId !== undefined && viewerId === row.author_id) } }
}

// 索引文件可能存在但是空的（构建中断 / 新机器上的占位文件），当成「还没整理好」，别让查询 500
function hasAnimeTable(): boolean {
  const h = openOfflineIndex()
  return !!h && offlineAnimeColumns(h).has('bgm_id')
}

function hasColumn(name: string): boolean {
  const h = openOfflineIndex()
  if (!h) return false
  return offlineAnimeColumns(h).has(name)
}

function visibleSql(): string {
  const h = openOfflineIndex()
  return h ? publicAnimeCondition(h) : '0'
}

function scoreOrderSql(): string {
  const enough = hasColumn('votes') ? `(votes >= ${MIN_VOTES}) DESC, ` : ''
  return `${enough}score DESC, (date = '') ASC, date DESC`
}

function colsSql(): string {
  return `bgm_id, name, name_cn, date, score, ${hasColumn('votes') ? 'votes' : '0 AS votes'}, tags${hasColumn('eps') ? ', eps' : ''}, NOT (${visibleSql()}) AS adult`
}

// 管理员保存后回传改好的那一张卡，前端原地替换，不用整页重载丢掉滚动位置
export function getCatalogItem(id: number): CatalogItem | null {
  const h = openOfflineIndex()
  if (!h || !hasAnimeTable()) return null
  const row = h.prepare(`SELECT ${colsSql()} FROM anime WHERE bgm_id = ?`).get(id) as IndexRow | undefined
  return row ? toItem(row, true) : null
}

function catalogTitle(id: number): string {
  const item = getCatalogItem(id)
  return item?.nameCn || item?.name || '番剧'
}

// 详情沿用目录可见性和管理员覆写，只按需读取公开归档文本，不经过私人鉴赏材料或在线详情
export function getCatalogDetails(id: number, restricted: boolean, viewerId?: number, admin = false): { ready: boolean; indexedEpisodes?: number; detail: { item: CatalogItem; aliases: string[]; endDate: string; summary: string; summaryStatus: 'available' | 'empty' | 'unavailable' } | null } {
  if (isSharedAnimeId(id)) {
    const row = findSharedAnime(id)
    if (!row || (row.adult && viewerId === undefined)) return { ready: true, detail: null }
    return { ready: true, detail: { item: toSharedItem(row, viewerId, admin), aliases: parseTags(row.aliases, 12),
      endDate: row.end_date, summary: row.summary, summaryStatus: 'available' } }
  }
  const h = openOfflineIndex()
  if (!h || !hasAnimeTable()) return { ready: false, detail: null }
  const summaryReady = hasColumn('summary')
  const row = h.prepare(`SELECT ${colsSql()}, aliases, ${hasColumn('end_date') ? 'end_date' : "'' AS end_date"}, ${summaryReady ? 'summary' : "'' AS summary"} FROM anime WHERE bgm_id = ? ${restricted ? '' : `AND (${visibleSql()})`}`).get(id) as (IndexRow & { aliases: string; end_date: string; summary: string }) | undefined
  if (!row) return { ready: true, detail: null }
  const summary = typeof row.summary === 'string' ? row.summary.trim().slice(0, 20_000) : ''
  return { ready: true, indexedEpisodes: Number(row.eps) || 0, detail: {
    item: toItem(row, false), aliases: parseTags(row.aliases, 20).map(alias => alias.slice(0, 200)), endDate: row.end_date, summary,
    summaryStatus: !summaryReady ? 'unavailable' : summary ? 'available' : 'empty',
  } }
}

// 目录快照：3 万行每次请求都在 SQLite 里全表扫两遍（计数 + 排序取页）再在 JS 里按题材扫一遍，
// 线上一次切换要等几百毫秒到秒级。排序键、可见性和生效标签只在索引换新（句柄变了）或管理员改标签时才变，
// 整表两种排序预排好，同一组条件复用匹配的 ID，卡片资料每页从当前数据读取
interface SnapshotEntry { id: number; eps: number; endDate: string; year: string; visible: boolean; tags: string[] }
interface CatalogSnapshot {
  episodeTotals: ReadonlyMap<number, number>
  handle: object | null; overrides: number; sharedVersion: number; byScore: SnapshotEntry[]; ordered: (order: AnimeOrder) => SnapshotEntry[]
  genres: { guest: TagCount[]; signedIn: TagCount[]; restricted: TagCount[] }
  matchedIds: Map<string, number[]>
}
const MATCHED_VIEWS_MAX = 12

// 快捷题材：收录部数够门槛的标签才露出来，按部数从多到少。频次最高的有一大半是 TV / 短片 / 年份 / 制作公司这类形式标签，
// 不是题材，所以由管理员逐个决定显示还是隐藏；纯年份标签默认隐藏，其余默认显示，管理员改过的以表里为准。
// 口径：2026-11-02 本地索引访客可见约 2.9 万部，共 17161 个标签；≥500 部 59 个、≥200 部 111 个、≥100 部 202 个、≥50 部 392 个。
// 取 100：中等题材（悬疑 248、魔法少女 216、推理 177、武侠 155）都进得来，管理员一次要审的约 200 个还审得完
export const GENRE_MIN_COUNT = 100

db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_genre (
    tag     TEXT PRIMARY KEY,
    visible INTEGER NOT NULL CHECK (visible IN (0, 1))
  );
`)
let genreRules: Map<string, boolean> | null = null
const defaultGenreVisible = (tag: string): boolean => !/^\d{4}$/.test(tag)
function genreVisible(tag: string): boolean {
  genreRules ??= new Map((db.prepare('SELECT tag, visible FROM catalog_genre').all() as { tag: string; visible: number }[]).map((r) => [r.tag, !!r.visible]))
  return genreRules.get(tag) ?? defaultGenreVisible(tag)
}

type TagCount = [tag: string, count: number]
function tagCounts(entries: SnapshotEntry[]): TagCount[] {
  const counts = new Map<string, number>()
  for (const e of entries) for (const tag of new Set(e.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  return [...counts].filter(([, n]) => n >= GENRE_MIN_COUNT).sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))
}

export interface GenreRow { tag: string; count: number; visible: boolean }

// 管理员看的是全部条目（含只给登录用户的）的计数，与他自己在目录里看到的一致
export function listGenresForAdmin(): GenreRow[] {
  const h = hasAnimeTable() ? openOfflineIndex() : null
  return catalogSnapshot(h).genres.restricted.map(([tag, count]) => ({ tag, count, visible: genreVisible(tag) }))
}

export function saveGenreVisibility(input: unknown, actor: number): void {
  if (!Array.isArray(input) || input.length > 1000) throw new CatalogEditError('题材列表格式不对')
  const rows = input.map((r: unknown) => r as { tag?: unknown; visible?: unknown })
  if (rows.some((r) => !r || typeof r.tag !== 'string' || !r.tag.trim() || r.tag.length > 40 || typeof r.visible !== 'boolean')) throw new CatalogEditError('题材列表格式不对')
  const upsert = db.prepare('INSERT INTO catalog_genre (tag, visible) VALUES (?, ?) ON CONFLICT(tag) DO UPDATE SET visible = excluded.visible')
  const previous = db.prepare<[string], { visible: number }>('SELECT visible FROM catalog_genre WHERE tag = ?')
  const changes = new Map(rows.map(r => [r.tag as string, r.visible as boolean]))
  db.transaction(() => {
    for (const [tag, visible] of changes) {
      const old = previous.get(tag)
      upsert.run(tag, Number(visible))
      if ((old ? !!old.visible : defaultGenreVisible(tag)) !== visible) {
        recordAdminAction(actor, visible ? 'genre.show' : 'genre.hide', '', tag)
      }
    }
  }).immediate()
  genreRules = null
}

let snapshot: CatalogSnapshot | null = null
let overrideVersion = 0

const cmp = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0)

function catalogSnapshot(h: ReturnType<typeof openOfflineIndex>): CatalogSnapshot {
  const sharedVersion = sharedAnimeVersion()
  const episodeTotals = externalEpisodeTotals()
  if (snapshot && snapshot.handle === h && snapshot.overrides === overrideVersion && snapshot.sharedVersion === sharedVersion && snapshot.episodeTotals === episodeTotals) return snapshot
  const overrides = new Map((db.prepare('SELECT bgm_id, tags FROM catalog_override WHERE tags IS NOT NULL').all() as { bgm_id: number; tags: string }[]).map((row) => [row.bgm_id, row.tags]))
  const enough = hasColumn('votes') ? `votes >= ${MIN_VOTES}` : '1'
  const tags = hasColumn('discovery_tags') ? 'coalesce(discovery_tags, tags)' : 'tags'
  const rows = h ? h.prepare(`SELECT bgm_id, date, score, ${hasColumn('votes') ? 'votes' : '0 AS votes'}, ${tags} AS tags, ${hasColumn('eps') ? 'eps' : '0 AS eps'}, ${hasColumn('end_date') ? 'end_date' : "'' AS end_date"}, (${visibleSql()}) AS visible, (${enough}) AS enough FROM anime ORDER BY bgm_id`).all() as { bgm_id: number; date: string; eps: number; end_date: string; score: number; tags: string; visible: number; enough: number; votes: number }[] : []
  const keyed = rows.map((row) => ({
    entry: { id: row.bgm_id, eps: episodeTotals.get(row.bgm_id) ?? (Number(row.eps) || 0), endDate: row.end_date, year: row.date.slice(0, 4), visible: !!row.visible, tags: parseTags(overrides.get(row.bgm_id) ?? row.tags, Number.MAX_SAFE_INTEGER) },
    date: row.date, score: row.score, enough: row.enough, votes: row.votes,
  }))
  for (const row of allSharedAnime()) keyed.push({
    entry: { id: row.bgm_id, eps: row.eps ?? 0, endDate: row.end_date, year: row.date.slice(0, 4), visible: !row.adult, tags: parseTags(row.tags, 12) },
    date: row.date, score: 0, enough: 0, votes: 0,
  })
  const sorted = new Map<AnimeOrder, SnapshotEntry[]>()
  const ordered = (order: AnimeOrder): SnapshotEntry[] => {
    const cached = sorted.get(order)
    if (cached) return cached
    const ascending = order.endsWith('-asc')
    const scoring = order.startsWith('score')
    const result = keyed.map(row => ({ row, value: metric(order, row.date, row.score, row.votes) }))
      .sort(({ row: a, value: x }, { row: b, value: y }) => {
        // 小样本只在有分的作品间降级，不能把缺分作品提到它们前面
        if (scoring && x && y && a.enough !== b.enough) return b.enough - a.enough
        return compareMetric(x, y, ascending)
          || (scoring ? compareMetric(a.date, b.date, false) : b.score - a.score)
          || a.entry.id - b.entry.id
      }).map(({ row }) => row.entry)
    sorted.set(order, result)
    return result
  }
  const byScore = ordered('score')
  snapshot = { handle: h, overrides: overrideVersion, sharedVersion, episodeTotals, byScore, ordered,
    genres: { guest: tagCounts(byScore.filter(e => e.visible)), signedIn: tagCounts(byScore.filter(e => e.visible || isSharedAnimeId(e.id))), restricted: tagCounts(byScore) },
    matchedIds: new Map() }
  return snapshot
}

function cacheMatches(cache: Map<string, number[]>, key: string, matches: number[]): void {
  cache.delete(key)
  cache.set(key, matches)
  if (cache.size > MATCHED_VIEWS_MAX) cache.delete(cache.keys().next().value!)
}

const renamedCatalogTitles = db.prepare('SELECT bgm_id, name_cn FROM catalog_override WHERE name_cn IS NOT NULL')

function locateByName(h: ReturnType<typeof openOfflineIndex>, entries: number[], keyword: string, adult: boolean, year: number): number[] {
  if (!entries.length) return []
  const indexed = h ? searchAnime(keyword, 30, year, entries, true) : []
  const shared = searchSharedAnime(keyword, 30, adult, year, entries)
  const needle = keyword.toLowerCase()
  const allowed = new Set(entries)
  const renamed = (renamedCatalogTitles.all() as { bgm_id: number; name_cn: string }[])
    .filter(row => allowed.has(row.bgm_id) && row.name_cn.toLowerCase().includes(needle))
    .map(row => row.bgm_id)
  return [...new Set([...renamed, ...indexed.map(hit => hit.bgmId), ...shared.map(hit => hit.bgmId)])].slice(0, 60)
}

export function listCatalog(opts: { q: string; locate?: string; year: number; sort: CatalogSort; offset: number; limit: number; adult: boolean; admin: boolean; restricted: boolean; missingCovers: boolean; viewerId?: number; include?: string[]; exclude?: string[]; maxEps?: number; finished?: boolean; around?: number[] }): { ready: boolean; total: number; items: CatalogItem[]; covered: number; admin: boolean; genres: string[]; planningReady: boolean; position?: CatalogPosition | null } {
  const h = hasAnimeTable() ? openOfflineIndex() : null
  const covered = (countDone.get() as { n: number }).n
  const snap = catalogSnapshot(h)
  if (!h && !snap.byScore.some(entry => opts.adult || entry.visible)) return { ready: false, total: 0, items: [], covered, admin: opts.admin, genres: [], planningReady: false }
  const planningReady = !h || (hasColumn('eps') && hasColumn('end_date'))
  const genres = (opts.restricted ? snap.genres.restricted : opts.adult ? snap.genres.signedIn : snap.genres.guest).map(([tag]) => tag).filter(genreVisible)
  const cols = colsSql()
  const include = opts.include ?? [], exclude = opts.exclude ?? []
  const maxEps = opts.maxEps ?? 0, finished = opts.finished ?? false
  const today = new Date().toISOString().slice(0, 10)
  const planningMatch = (e: SnapshotEntry): boolean => matchesPlanning(e.eps, e.endDate, maxEps, finished, today)
  const hasPlanning = maxEps > 0 || finished
  const hasTags = include.length > 0 || exclude.length > 0
  const tagMatch = (e: SnapshotEntry): boolean => include.every((tag) => e.tags.includes(tag)) && !exclude.some((tag) => e.tags.includes(tag))
  const coverIds = opts.missingCovers ? {
    defaults: new Set(defaultCoverIds.all().map(row => row.bgm_id)),
    overrides: manualCoverIds(),
    shared: new Set(sharedCoverIds.all().map(row => row.bgm_id)),
  } : null
  const visible = (e: SnapshotEntry): boolean => e.visible || (isSharedAnimeId(e.id) ? opts.adult : opts.restricted)
  const coverMatch = (e: SnapshotEntry): boolean => !coverIds || (isSharedAnimeId(e.id)
    ? !coverIds.shared.has(e.id) : !coverIds.overrides.has(e.id) && (!e.visible || !coverIds.defaults.has(e.id)))
  const asItem = (row: IndexRow | SharedAnimeRow): CatalogItem => 'author_id' in row ? toSharedItem(row, opts.viewerId, opts.admin) : toItem(row, opts.admin)
  const windowOf = (entries: number[]): { page: number[]; position?: CatalogPosition | null } => {
    if (!opts.around) return { page: entries.slice(opts.offset, opts.offset + opts.limit) }
    // 先做与普通翻页完全相同的可见性、筛选和排序，再按书签顺序找第一个仍在列表里的作品
    const candidates = new Set(opts.around)
    const ranks = new Map<number, number>()
    for (const [rank, id] of entries.entries()) {
      if (candidates.has(id)) ranks.set(id, rank)
      if (ranks.size === candidates.size) break
    }
    for (const id of opts.around) {
      const rank = ranks.get(id)
      if (rank === undefined) continue
      const offset = Math.max(0, Math.min(rank - Math.floor(opts.limit / 2), entries.length - opts.limit))
      return { page: entries.slice(offset, offset + opts.limit), position: { id, offset } }
    }
    return { page: [], position: null }
  }
  const q = opts.q.trim()
  const key = JSON.stringify([opts.adult, opts.restricted, opts.sort, q, opts.year, maxEps, finished ? today : '', [...include].sort(), [...exclude].sort()])
  let matched = coverIds ? undefined : snap.matchedIds.get(key)
  if (!matched && q) {
    // 不按相关度预截断，否则排序和翻页都只能看到前 120 条
    const candidates = snap.ordered(opts.sort).filter(e => visible(e) && tagMatch(e) && planningMatch(e) && coverMatch(e)).map(e => e.id)
    const hits = new Set([
      ...(h ? searchAnime(q, candidates.length, opts.year, candidates, opts.restricted) : []),
      ...searchSharedAnime(q, candidates.length, opts.adult, opts.year, candidates),
    ].map(hit => hit.bgmId))
    matched = candidates.filter(id => hits.has(id))
  } else if (!matched) {
    const year = opts.year > 0 ? String(opts.year) : ''
    matched = snap.ordered(opts.sort)
      .filter(e => visible(e) && (!year || e.year === year) && (!hasTags || tagMatch(e)) && planningMatch(e) && coverMatch(e))
      .map(e => e.id)
  }
  if (!coverIds) cacheMatches(snap.matchedIds, key, matched)
  const locate = opts.locate?.trim()
  if (locate) {
    const locateKey = JSON.stringify([key, locate])
    matched = (coverIds ? undefined : snap.matchedIds.get(locateKey)) ?? locateByName(h, matched, locate, opts.adult, opts.year)
    if (!coverIds) cacheMatches(snap.matchedIds, locateKey, matched)
  }
  const { page: ids, position } = windowOf(matched)
  const indexRows = h ? h.prepare(`SELECT ${cols} FROM anime WHERE bgm_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as IndexRow[] : []
  const byId = new Map(indexRows.map((r) => [r.bgm_id, r]))
  const rows = ids.map(id => isSharedAnimeId(id) ? findSharedAnime(id) : byId.get(id)).filter((r): r is IndexRow | SharedAnimeRow => !!r)
  return { ready: true, total: matched.length, items: rows.map(asItem), covered, admin: opts.admin, genres, planningReady, position }
}

// ── 管理员编辑 ───────────────────────────────────────────────────────────────

export class CatalogEditError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 429 = 400, readonly code?: string) { super(message) }
}

const MAX_TAGS = 10
const COVER_MIME = new Set<string>(COVER_IMAGE_TYPES)
const COVER_FETCH_UA = 'MapleTools-Web/0.1 (https://github.com/AlcMaple/tools)'
const coverFile = (id: number): string => join(catalogCoversDir, String(id))

function existsInIndex(id: number): boolean {
  const h = openOfflineIndex()
  return !!h && hasAnimeTable() && !!h.prepare('SELECT 1 FROM anime WHERE bgm_id = ?').get(id)
}

function indexedAnimeAdultFlag(id: number): number | undefined {
  const h = openOfflineIndex()
  if (!h || !hasAnimeTable()) return undefined
  const row = h.prepare(`SELECT NOT (${visibleSql()}) AS adult FROM anime WHERE bgm_id = ?`).get(id) as { adult: number | null } | undefined
  return row?.adult ?? undefined
}

export function isPublicIndexedAnime(id: number): boolean {
  return indexedAnimeAdultFlag(id) === 0
}

const upsertText = db.prepare(`
  INSERT INTO catalog_override (bgm_id, name_cn, tags, updated_at) VALUES (@id, @name_cn, @tags, @now)
  ON CONFLICT(bgm_id) DO UPDATE SET name_cn = excluded.name_cn, tags = excluded.tags
`)
const dropEmpty = db.prepare("DELETE FROM catalog_override WHERE bgm_id = ? AND name_cn IS NULL AND tags IS NULL AND cover_mime = '' AND cover_url = ''")

// null = 恢复成索引里的；标签按顺序去重，空数组也是一种手改（明确不要任何标签）
export function saveCatalogText(id: number, input: { nameCn: unknown; tags: unknown }, actor: number): void {
  if (!existsInIndex(id)) throw new CatalogEditError('索引里没有这部番', 404)
  let nameCn: string | null = null
  if (input.nameCn != null) {
    if (typeof input.nameCn !== 'string') throw new CatalogEditError('中文名格式不对')
    nameCn = input.nameCn.trim().slice(0, 120)
  }
  let tags: string | null = null
  if (input.tags != null) {
    if (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== 'string')) throw new CatalogEditError('标签格式不对')
    const list = [...new Set((input.tags as string[]).map((t) => t.trim().slice(0, 20)).filter(Boolean))]
    if (list.length > MAX_TAGS) throw new CatalogEditError(`标签最多 ${MAX_TAGS} 个`)
    tags = JSON.stringify(list)
  }
  db.transaction(() => {
    const old = overrideRow.get(id)
    const nameChanged = (old?.name_cn ?? null) !== nameCn
    const tagsChanged = (old?.tags ?? null) !== tags
    if (!nameChanged && !tagsChanged) return
    const previousName = nameChanged ? catalogTitle(id) : ''
    upsertText.run({ id, name_cn: nameCn, tags, now: Date.now() })
    dropEmpty.run(id)
    const title = catalogTitle(id)
    const detail = [nameChanged && `中文名：${previousName} → ${title}`, tagsChanged && (tags === null ? '恢复默认标签' : '修改标签')].filter(Boolean).join('；')
    recordAdminAction(actor, 'anime.edit', id, title, detail)
  }).immediate()
  overrideVersion++
}

const priorCoverUpdate = db.prepare<[number, number, number]>('SELECT 1 FROM catalog_cover_updates WHERE day = ? AND admin_id = ? AND bgm_id = ?')
const coverUpdateCount = db.prepare<[number, number], { n: number }>('SELECT count(*) AS n FROM catalog_cover_updates WHERE day = ? AND admin_id = ?')
const recordCoverUpdate = db.prepare('INSERT OR IGNORE INTO catalog_cover_updates (day, admin_id, bgm_id) VALUES (?, ?, ?)')
const pruneCoverUpdates = db.prepare('DELETE FROM catalog_cover_updates WHERE day < ?')
const upsertCoverOverride = db.prepare(`
  INSERT INTO catalog_override (bgm_id, cover_mime, cover_url, updated_at) VALUES (?, ?, '', ?)
  ON CONFLICT(bgm_id) DO UPDATE SET cover_mime = excluded.cover_mime, cover_url = '', updated_at = excluded.updated_at
`)

function checkCoverQuota(adminId: number, id: number): number {
  if (!isAdminUid(adminId)) throw new CatalogEditError('只有管理员能编辑', 403)
  const day = Math.floor((Date.now() + BEIJING_OFFSET) / DAY)
  if (
    COVER_DAILY_LIMIT > 0 &&
    !priorCoverUpdate.get(day, adminId, id) &&
    (coverUpdateCount.get(day, adminId)?.n ?? 0) >= COVER_DAILY_LIMIT
  ) {
    throw new CatalogEditError(`今天已更新 ${COVER_DAILY_LIMIT} 部番剧的封面，北京时间零点恢复额度`, 429, 'CATALOG_COVER_DAILY_LIMIT')
  }
  return day
}

// 换图、转存、恢复默认共用原来的按作品计额规则，纠正同一份原图的格式不算换图
export function writeCatalogCoverRecord(adminId: number, id: number, mime: string, metadataOnly = false) {
  const current = overrideRow.get(id)
  if (!metadataOnly) {
    const day = checkCoverQuota(adminId, id)
    pruneCoverUpdates.run(day)
    recordCoverUpdate.run(day, adminId, id)
  }
  upsertCoverOverride.run(id, mime, Math.max(Date.now(), (current?.updated_at ?? 0) + 1))
  if (!mime) dropEmpty.run(id)
  pendingCount = undefined
}

async function storeCover(adminId: number, id: number, image: { bytes: Uint8Array; mime: string } | null, expectedIndex = openOfflineIndex(), link = false): Promise<void> {
  const file = coverFile(id)
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    if (image) await writeFile(tmp, image.bytes, { flag: 'wx' })
    if (expectedIndex !== openOfflineIndex()) throw new CatalogEditError('作品资料已更新，请重新打开后再保存', 409)
    commitCatalogFile(file, image ? tmp : null, () => {
      const current = overrideRow.get(id)
      const hadCover = !!(current?.cover_mime || current?.cover_url)
      if (!image && !hadCover) return false
      writeCatalogCoverRecord(adminId, id, image?.mime ?? '')
      coverChange(0,id,adminId,!image ? '恢复默认' : link ? '链接导入' : hadCover ? '更换全站封面' : '上传全站封面',catalogTitle(id),image?.bytes)
      recordAdminAction(adminId, !image ? 'cover.remove' : hadCover ? 'cover.update' : 'cover.upload', id, catalogTitle(id),
        image ? '目录封面' : '恢复默认封面')
      return true
    })
  } finally {
    if (image) {
      try { rmSync(tmp, { force: true }) } catch (error) { console.warn('[catalog] 封面临时文件清理失败', error) }
    }
  }
}

export async function saveCatalogCover(id: number, file: File, adminId: number): Promise<void> {
  if (!existsInIndex(id)) throw new CatalogEditError('索引里没有这部番', 404)
  if (!COVER_MIME.has(file.type)) throw new CatalogEditError('只支持 PNG / JPEG / WebP / GIF')
  if (file.size > COVER_IMAGE_MAX_BYTES) throw new CatalogEditError('图片不能超过 4MB')
  checkCoverQuota(adminId, id)
  const expectedIndex = openOfflineIndex()
  const bytes = new Uint8Array(await file.arrayBuffer())
  const mime = sniffCoverMime(bytes)
  if (!mime || !await validCover(bytes, mime)) throw new CatalogEditError('图片格式不支持')
  await storeCover(adminId, id, { bytes, mime }, expectedIndex)
}

const COVER_URL_MAX = 1000
const IS_DEV = process.env.NODE_ENV !== 'production' && !process.env.VERCEL

// 本地开发走 Clash fake-ip 时 DNS 给的是 198.18.x，直连它就是走 TUN，开发环境放行
function allowedAddress(address: string): boolean {
  return publicAddress(address) || (IS_DEV && isIP(address) === 4 && /^198\.(18|19)\./.test(address))
}

// 地址是管理员填的，仍要挡住内网：每一跳都解析并校验，再把连接固定到校验过的那个地址上。
// 不带 Referer：百科图床对外站 Referer 回 403。失败不重试，原因原样报给管理员
async function downloadCover(start: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const signal = AbortSignal.timeout(20_000)
  let current = start
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(current)
    if (u.protocol !== 'https:' && !(hop > 0 && u.protocol === 'http:')) throw new CatalogEditError('图片地址要以 https:// 开头')
    if (u.username || u.password) throw new CatalogEditError('图片地址不能带账号密码')
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true })
    if (!addresses.length || addresses.some((a) => !allowedAddress(a.address))) throw new CatalogEditError('不能用内网地址的图片')
    const pinned = addresses[0].address
    const dispatcher = new Agent({ connect: { lookup: (_h, options, callback) => lookupAddress(pinned, options, callback) } })
    try {
      const res = await undiciFetch(current, {
        redirect: 'manual',
        dispatcher,
        signal,
        headers: { 'User-Agent': COVER_FETCH_UA, Accept: 'image/webp,image/png,image/jpeg,image/gif' },
      })
      const location = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel()
        current = new URL(location, current).toString()
        continue
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel()
        throw new CatalogEditError(`图片所在网站返回 HTTP ${res.status}，可以先存到本地再上传`)
      }
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const part of res.body) {
        size += part.byteLength
        if (size > COVER_IMAGE_MAX_BYTES) throw new CatalogEditError('图片不能超过 4MB')
        chunks.push(part)
      }
      const bytes = Buffer.concat(chunks, size)
      // 图床会按 Accept 换格式，响应的 Content-Type 不一定和实际图片一致。
      const mime = sniffCoverMime(bytes)
      if (!mime || !await validCover(bytes, mime)) throw new CatalogEditError('这个地址不是 PNG / JPEG / WebP / GIF 图片')
      return { bytes, mime }
    } finally {
      await dispatcher.close()
    }
  }
  throw new CatalogEditError('图片地址跳转次数太多')
}

// 网图在保存时就下载到服务器，之后和本地上传走同一条路。直接把外链交给浏览器会裂：
// 百科图床按 Referer 防盗链，维基图床国内直连不通
export async function fetchCatalogCoverUrl(id: number, raw: unknown, adminId: number) {
  if (!existsInIndex(id)) throw new CatalogEditError('索引里没有这部番', 404)
  if (typeof raw !== 'string' || !raw.trim()) throw new CatalogEditError('请填写图片地址')
  if (isTruncatedUrl(raw)) throw new CatalogEditError('这个地址中间被「…」省略了一段，请复制完整的图片地址')
  let url: URL
  try { url = new URL(raw.trim()) } catch { throw new CatalogEditError('图片地址格式不对') }
  if (url.protocol === 'http:') url.protocol = 'https:'
  const value = url.toString()
  if (value.length > COVER_URL_MAX) throw new CatalogEditError('图片地址太长')
  checkCoverQuota(adminId, id)
  try {
    return await downloadCover(value)
  } catch (error) {
    console.warn(`[catalog] 网图封面下载失败 bgm_id=${id} host=${url.hostname}:`, error)
    if (error instanceof CatalogEditError) throw error
    const timedOut = error instanceof Error && error.name === 'TimeoutError'
    throw new CatalogEditError(timedOut ? '服务器 20 秒内没下载完这张图，可以先存到本地再上传' : '服务器连不上图片所在网站，可以先存到本地再上传')
  }
}

export async function saveCatalogCoverUrl(id: number, raw: unknown, adminId: number): Promise<void> {
  const expectedIndex = openOfflineIndex()
  const image = await fetchCatalogCoverUrl(id, raw, adminId)
  await storeCover(adminId, id, image, expectedIndex, true)
}

export async function clearCatalogCover(id: number, adminId: number): Promise<void> {
  await storeCover(adminId, id, null)
}

// 历史外链也必须先经过条目鉴权，浏览器不再需要直连第三方图床
type LegacyImage = Awaited<ReturnType<typeof downloadCover>>
const legacyJobs = new Map<string, Promise<LegacyImage>>()
const legacyImages = new Map<string, LegacyImage>()
const legacyFailures = new Map<string, number>()

async function readLegacyCover(id: number, ov: OverrideRow): Promise<LegacyImage> {
  const key = id + ':' + ov.updated_at
  const hit = legacyImages.get(key)
  if (hit) return hit
  const pending = legacyJobs.get(key)
  if (pending) return pending
  if (legacyJobs.size >= 4 || (legacyFailures.get(key) ?? 0) > Date.now()) throw new Error('legacy cover unavailable')
  const job = downloadCover(ov.cover_url.replace(/^http:/i, 'https:')).then(image => {
    // 最多保留 8 × 4 MiB，不写入公共 BGM 缓存，也不在 GET 时改用户数据
    if (legacyImages.size >= 8) legacyImages.delete(legacyImages.keys().next().value!)
    legacyImages.set(key, image)
    return image
  }).catch((error: unknown) => {
    if (legacyFailures.size >= 256) legacyFailures.delete(legacyFailures.keys().next().value!)
    legacyFailures.set(key, Date.now() + 15 * 60_000)
    const reason = error instanceof CatalogEditError ? error.message : error instanceof Error ? error.name : 'unknown'
    console.warn('[catalog:legacy-cover]', id, reason)
    throw error
  }).finally(() => { legacyJobs.delete(key) })
  legacyJobs.set(key, job)
  return job
}

export async function readCatalogCover(id: number): Promise<(LegacyImage & { updatedAt: number }) | null> {
  const ov = overrideRow.get(id)
  if (!ov) return null
  if (!ov.cover_mime) return legacyCoverUrl(ov.cover_url) ? { ...await readLegacyCover(id, ov), updatedAt: ov.updated_at } : null
  try {
    return { bytes: await readFile(coverFile(id)), mime: ov.cover_mime, updatedAt: ov.updated_at }
  } catch (error) {
    console.warn(`[catalog] 手动封面文件读取失败 bgm_id=${id}:`, error)
    return null
  }
}

// 只读本机已有的封面记录，不触发任何 BGM 请求
export function cachedSubjectCoverPath(id: number): string | null {
  const ov = overrideRow.get(id)
  if (ov && hasCatalogCoverOverride(ov)) return `/api/catalog/${id}/cover-file?v=${ov.updated_at}`
  return cachedDefaultCoverPath(id)
}

export function cachedDefaultCoverPath(id: number): string | null {
  const row = coverRow.get(id) as { path: string } | undefined
  if (!row?.path) return null
  try {
    const url = new URL(row.path)
    if (url.hostname !== 'lain.bgm.tv' || !/^\/(r\/\d{2,4}\/)?pic\//.test(url.pathname)) return null
    return `/api/cover${bgmDisplayPath(url.pathname)}`
  } catch { return null }
}

export function warmCatalogSnapshot(): void {
  try {
    if (hasAnimeTable()) catalogSnapshot(openOfflineIndex())
  } catch (error) {
    console.warn('[catalog] 快照预热失败', error)
  }
}

// ── 后台补封面 ───────────────────────────────────────────────────────────────

async function fetchSubjectCover(id: number, beforeFetch: () => void): Promise<string> {
  return scheduleBgmMetadataRequest(async () => {
    beforeFetch()
    const url = `https://api.bgm.tv/v0/subjects/${id}`
    let response: Response
    try {
      response = await fetch(url, {
        headers: { 'User-Agent': 'MapleTools-Web/0.1 (https://github.com/AlcMaple/tools)' },
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      noteBgmRequest(url, null)
      throw error
    }
    noteBgmRequest(url, response.status)
    if (response.status === 429) {
      noteMetadataRateLimit()
      await response.body?.cancel()
      throw new Error('BGM HTTP 429')
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`BGM HTTP ${response.status}`)
    }
    const data = await response.json() as { id?: number; images?: Record<string, unknown> | null }
    if (!data || (data.id !== undefined && data.id !== id)) throw new Error('invalid subject')
    const images = data.images
    if (images != null && (typeof images !== 'object' || Array.isArray(images))) throw new Error('invalid subject')
    const raw = images?.large || images?.common
    if (!raw) {
      if (data.id !== id || Object.values(images ?? {}).some(v => v !== '' && v != null)) throw new Error('invalid subject')
      return ''
    }
    if (typeof raw !== 'string') throw new Error('invalid cover URL')
    const pic = new URL(raw)
    if (pic.hostname !== 'lain.bgm.tv') throw new Error('invalid cover URL')
    const m = pic.pathname.match(/\/pic\/.*/)
    if (!m || !COVER_PATH_RE.test(m[0])) throw new Error('invalid cover URL')
    return bgmDisplayPath(m[0])
  }, 'low')
}

interface CoverState { status: 'ok' | 'none' | 'error'; path: string; checked_at: number }

// 多久后再问一次 BGM。新番立项时常常还没有海报（记成 none），开播前后又会把先导图换成正式海报，
// 所以放送日期在半年内或还没定的番要定期复查；老番的封面基本不再变，none 也只隔很久再看一眼
function recheckAfter(state: CoverState, date: string, now: number): number {
  if (state.status === 'error') return coverFailureDelayMs
  const airing = !date || Date.parse(date) > now - 180 * DAY
  if (state.status === 'none') return airing ? 14 * DAY : 180 * DAY
  return airing ? 30 * DAY : Infinity
}

function coverScope(h: NonNullable<ReturnType<typeof openOfflineIndex>>) {
  const safe = h.prepare("SELECT 1 FROM sqlite_master WHERE name='protected_anime'").get() ? "AND bgm_id NOT IN (SELECT bgm_id FROM protected_anime)" : ""
  return `bgm_id > 0 AND bgm_id < ${ARCHIVE_START} AND ${publicAnimeCondition(h)} ${safe}`
}

class CoverSuperseded extends Error {}

function needsCatalogCover(id: number) {
  const h = openOfflineIndex()
  return !!h && offlineAnimeColumns(h).has('bgm_id') && !hasCatalogCoverOverride(overrideRow.get(id)) &&
    !!h.prepare(`SELECT 1 FROM anime WHERE bgm_id = ? AND ${coverScope(h)}`).get(id)
}

// 先补从没问过的，全补过之后再轮到到期复查的；顺序都跟目录默认的评分排序一致，先补用户最先看到的那批
function nextDue(): { id: number; date: string; prev: CoverState | undefined } | null {
  const h = openOfflineIndex()
  if (!h || !hasAnimeTable()) return null
  const states = new Map((db.prepare('SELECT bgm_id, status, path, checked_at FROM anime_cover').all() as (CoverState & { bgm_id: number })[]).map((r) => [r.bgm_id, r]))
  const manual = manualCoverIds()
  const now = Date.now()
  let stale: { id: number; date: string; prev: CoverState } | null = null
  for (const row of h.prepare(`SELECT bgm_id, date FROM anime WHERE ${coverScope(h)} ORDER BY ${scoreOrderSql()}`).iterate() as Iterable<{ bgm_id: number; date: string }>) {
    if (manual.has(row.bgm_id)) continue
    const state = states.get(row.bgm_id)
    if (!state) return { id: row.bgm_id, date: row.date, prev: undefined }
    if (!stale && now - state.checked_at > recheckAfter(state, row.date, now)) stale = { id: row.bgm_id, date: row.date, prev: state }
  }
  return stale
}

let running = false
let nextCheck: number | null = null
let paused = false

let pendingCount: { index: ReturnType<typeof openOfflineIndex>; until:number; value:number } | undefined

export function coverOperations(): Operations['covers'] {
  const h = openOfflineIndex()
  let unchecked: number | null = null
  if (pendingCount && pendingCount.index === h && pendingCount.until > Date.now()) {
    unchecked = pendingCount.value
  } else if (h && hasAnimeTable()) {
    // 两份库的条目范围不同，不能用索引总数减去成功数代替未查数
    const ids = new Set(h.prepare<[],{bgm_id:number}>(`SELECT bgm_id FROM anime WHERE ${coverScope(h)}`).all().map(r=>r.bgm_id))
    for (const id of manualCoverIds()) ids.delete(id)
    for (const row of db.prepare<[],{bgm_id:number}>('SELECT bgm_id FROM anime_cover').iterate()) ids.delete(row.bgm_id)
    unchecked = ids.size
    pendingCount = { index:h, until:Date.now()+60000, value:unchecked }
  }
  const { checked } = db.prepare<[], { checked: number | null }>('SELECT max(checked_at) AS checked FROM anime_cover').get()!
  return {
    state: process.env.CATALOG_COVER_BACKFILL === '0' ? 'disabled' : running ? 'running' :
      paused ? 'paused' : nextCheck ? 'scheduled' : 'idle',
    next: nextCheck, checked, unchecked, count: (countDone.get() as { n: number }).n,
  }
}

function planCheck(delay: number, limited = false) {
  paused = limited
  nextCheck = Date.now() + delay
  setTimeout(() => void backfillLoop(), delay)
}

function msUntilTomorrow(): number {
  const next = new Date()
  next.setHours(24, 5, 0, 0)
  return next.getTime() - Date.now()
}

export async function backfillNextCover(): Promise<'empty' | 'paused' | 'checked'> {
  const due = nextDue()
  if (!due) return 'empty'
  prepareCoverHistory()
  const { id, date, prev } = due
  const target = { source: 'catalog' as const, bgmId: id }
  const kept = prev?.status === 'ok'
  const started = Date.now()
  // 两个队列都可能等到管理员换图或周档切换；过期的响应也不能推进默认图的复查时间
  const check = () => {
    if (!needsCatalogCover(id)) throw new CoverSuperseded()
  }
  let stage: BackfillStage = 'subject'
  try {
    const path = await fetchSubjectCover(id, check)
    check()
    if (path) {
      stage = 'image'
      await getBgmCover(path, 'low', true, check)
      check()
    }
    stage = 'save'
    // 复查没有新图时保留旧图，但不能把它当成本轮已经下载成功
    saveCover.run(id, path ? `https://lain.bgm.tv${path}` : kept ? prev.path : '', path || kept ? 'ok' : 'none', Date.now())
    const followup = recordFollowup(target, path ? 'cover' : kept ? 'kept' : 'noPoster')
    tally('covers', { added: !!path && !kept, noPoster: !path, followup })
  } catch (error) {
    if (error instanceof CoverSuperseded) return 'checked'
    const pause = pausesCover(backfillCode(error))
    if (stage !== 'save' && !needsCatalogCover(id)) {
      console.warn(`[catalog] 条目已退出封面补全，忽略晚到的请求错误 bgm_id=${id}`, error)
      return pause ? 'paused' : 'checked'
    }
    if (pause || stage === 'save') {
      recordFailure(target, stage, error, started, { kept })
      return 'paused'
    }
    const state: CoverState = { status: kept ? 'ok' : 'error', path: kept ? prev.path : '', checked_at: Date.now() }
    try {
      saveCover.run(id, state.path, state.status, state.checked_at)
    } catch (writeError) {
      console.warn(`[catalog] 补封面失败且无法保存检查状态 bgm_id=${id}`, error)
      recordFailure(target, 'save', writeError, started, { kept })
      return 'paused'
    }
    // 等到下一次具备资格时可能已经过了新番复查期，扫描时间也不是单条重试的承诺
    const earliest = state.checked_at + recheckAfter(state, date, state.checked_at)
    const eligibleAt = Number.isFinite(recheckAfter(state, date, earliest)) ? earliest : null
    recordFailure(target, stage, error, started, { kept, eligibleAt })
  }
  if (!prev) pendingCount = undefined
  return 'checked'
}

async function backfillLoop(): Promise<void> {
  if (running) return
  running = true
  nextCheck = null
  paused = false
  try {
    for (;;) {
      const result = await backfillNextCover()
      if (result !== 'checked') {
        planCheck(msUntilTomorrow(), result === 'paused')
        return
      }
      await new Promise((resolve) => setTimeout(resolve, BACKFILL_GAP_MS))
    }
  } finally {
    running = false
  }
}

export function startCatalogCoverBackfill(): void {
  if (process.env.CATALOG_COVER_BACKFILL === '0') return
  // 启动后先让周历、追番这些前台请求走完再开始
  planCheck(60_000)
}
