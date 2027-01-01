import { bgmDisplayPath } from '../shared/cover-image'
import { isProtectedAnime } from './bgm/anime-index'
import { EPISODE_LIMITS } from '../shared/catalog-planning'
import { parseCatalogPerformance } from '../shared/catalog-performance'
import { isAnimeOrder } from '../shared/anime-order'
import { isCatalogPositionIds } from '../shared/catalog-position'
import { downloadKeywords } from '../shared/catalog-downloads'
import { isCatalogAnimeId, isSharedAnimeId } from '../shared/shared-anime'
import { findSharedAnime, readSharedAnimeCover, readSharedAnimeSubmission, searchSharedAnime, sharedAnimeBodyLimit, sharedAnimeCount, sharedAnimeCoverUrl, sharedAnimeData, SharedAnimeError, updateSharedAnime } from './shared-anime'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { canSeeRestrictedCatalog, isAdminUid } from './admin'
import bootLog from './boot-log'
// 监控要最先加载：Sentry.init 是这个模块的导入副作用，必须早于它可能包裹的业务模块，
// 否则将来任何一个自动 integration 被重新打开都会因为加载顺序而静默失效。
import { captureCatalogPerformance, monitoringErrorHandler, monitoringMiddleware } from './monitoring'
import { cachedCalendar, getCalendar, coverUrl as bgmCoverUrl, type CalendarWeekday } from './bgm/calendar'
import { bgmHealth, noteBgmRequest } from './bgm/bgm-health'
import { deriveSeason, getSeason, isBackfillable, isSeasonKey, listSeasons, seasonKeyOf } from './bgm/calendar-history'
import { CatalogEditError, clearCatalogCover, getCatalogDetails, getCatalogItem, listGenresForAdmin, saveGenreVisibility, saveCatalogCoverUrl, isPublicIndexedAnime, listCatalog, relatedCatalog, readCatalogCover, saveCatalogCover, saveCatalogText, cachedSubjectCoverPath } from './bgm/catalog'
import { officialDownloadPages, configuredExternalWatchIds, ExternalWatchError, readExternalWatch, reconcileWatchEpisodes, resolveExternalWatch, saveExternalWatch } from './bgm/external-watch'
import { CoverError, getBgmCover, getBgmPreview, noteMetadataRateLimit, scheduleBgmMetadataRequest } from './bgm/cover-proxy'
import { getDerivedCoverThumb, wantsOriginalCover } from './bgm/cover-webp'
import { searchAnime, indexStatus, isRestrictedIndexedAnime } from './bgm/anime-index'
import { searchAdditions } from './bgm/search-additions'
import { searchOnline } from './bgm/search-online'
import auth, { clientIp, getSession, rateLimited } from './auth'
import { findDownloads } from './catalog-downloads/sources'
import { downloadSubject } from './catalog-downloads/subject'
import { DownloadEditError, readManual, saveManual } from './catalog-downloads/links'
import announcements from './announcement'
import feedback from './feedback'
import oauth from './oauth'
import tracks, { currentWatchEpisode } from './tracks'
import girigiri from './girigiri'
import player from './player'
import xifan from './xifan'
import rewards from './rewards-api'
import community from './community'
import reviews from './reviews'
import backup from './backup'
import orderJudge from './order-judge'
import orderJudgeScope from './order-judge-scope'
import agentHistory from './agent/history-api'
import agentGuest from './agent/guest-api'
import { maintenanceMode } from './maintenance'
import { sameOriginGuard, securityHeaders } from './security'

// 本地开发通常没有 5.6MB 的 bgm_index.db（生成它要下载 400MB+ 官方离线档）。
// 仅 localhost 且本地索引未就绪时，借线上公开的**离线结果**返回同形数据；追番写入、
// 登录和稀饭会话仍全部留在本地。生产有自己的索引，不会走这里。
const DEV_SEARCH_ORIGIN = process.env.DEV_SEARCH_ORIGIN || 'https://anime.alcmaple.cn'

// 本地开发没有索引时每次搜索都要翻山越岭问线上：不去重、不缓存、超时 12 秒，回填弹窗一开
// 还会先发一次空查询，用户看到的就是「纱雾正在翻目录」转很久。同一个词 60 秒内共用一份结果 /
// 一个在途请求；失败也短暂记住，避免在代理黑洞时每次输入都再等满超时。
const DEPLOYED_TIMEOUT_MS = 6000
const DEPLOYED_TTL_MS = 60_000
const deployedCache = new Map<string, { at: number; value: Promise<Record<string, unknown> | null> }>()

async function fetchDeployedSearch(q: string): Promise<Record<string, unknown> | null> {
  try {
    const url = new URL('/api/search', DEV_SEARCH_ORIGIN)
    url.searchParams.set('q', q)
    url.searchParams.set('mode', 'local')
    const response = await fetch(url, { signal: AbortSignal.timeout(DEPLOYED_TIMEOUT_MS) })
    if (!response.ok) return null
    const data = (await response.json()) as Record<string, unknown>
    // 只接受离线来源（source=local/learned）。当前 /api/search 在 mode=local 下不会在线兜底，
    // 这一层是防御：万一对端跑着某个会自动回退到 BGM 的旧版本，也不采用它的 online 结果。
    return data.ready === true
      && (data.source === 'local' || data.source === 'learned')
      && Array.isArray(data.data)
      ? data
      : null
  } catch (error) {
    console.warn(`[search] 借线上离线索引失败 q="${q}": ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

function searchFromDeployedWeb(q: string): Promise<Record<string, unknown> | null> {
  const now = Date.now()
  const hit = deployedCache.get(q)
  if (hit && now - hit.at < DEPLOYED_TTL_MS) return hit.value
  if (deployedCache.size > 200) deployedCache.clear()
  const value = fetchDeployedSearch(q)
  deployedCache.set(q, { at: now, value })
  return value
}

// 单一 Hono 应用 = API 的唯一真相源。本地开发经 vite.config 的 dev-server 插件跑，
// 生产经 web/api/[[...route]].ts 在 Vercel serverless 跑，将来迁 VPS 用 @hono/node-server
// 直接跑 —— 三处都是这一个 app，路由只写一遍。
const app = new Hono()

// 最外层先给每个请求 request id，并在配置 SENTRY_DSN 时采集未处理异常与低采样性能 trace。
app.use('*', monitoringMiddleware())
app.onError(monitoringErrorHandler())
// 先挂在所有路由上：VPS 的静态 dist、API 和 Vercel serverless 都走同一套响应头。
app.use('*', securityHeaders())
// 服务器上建 DATA_DIR/MAINTENANCE 文件即进入维护页，删掉恢复；必须排在所有路由和静态文件之前。
app.use('*', maintenanceMode())
// 所有写请求都先过来源校验；SameSite=Strict 仍是 Cookie 层的第二道防线。
app.use('/api/*', sameOriginGuard())

app.route('/api/boot-log', bootLog)

app.get('/api/health', (c) => c.json({ ok: true }))
// BGM 连通状态（被动记账，不会去请求 BGM）。ok / idle 返回 200；被限流 / 大面积失败返回 503，
// 方便外部监控直接按状态码判断，具体原因看 body。
app.get('/api/health/bgm', (c) => {
  const health = bgmHealth()
  c.header('Cache-Control', 'no-store')
  return c.json(health, health.state === 'ok' || health.state === 'idle' ? 200 : 503)
})

// 账号体系：注册 / 登录 / 登出 / me。
app.route('/api/auth', auth)

// 第三方 OIDC 登录（Google，凭据未配时入口自动隐藏）。回调路径与 Google 控制台登记的
// https://anime.alcmaple.cn/api/auth/oauth/google/callback 一致，本地联调需另登记 localhost URI。
app.route('/api/auth/oauth', oauth)

// 积分、邀请、权益兑换与幸运扭蛋。页面视觉另行设计，服务端合同先保持独立。
app.route('/api/rewards', rewards)


// 公开追番大厅：只读、无需登录；具体用户是否可见由 users.tracks_public 控制。
app.route('/api/community', community)

// 首页开屏后的站内公告：登录账号可为当前公告版本保存“暂不再显示”偏好。
app.route('/api/announcements', announcements)
app.route('/api/feedback', feedback)

// 追番：列表 / 增改（字段级 patch）/ 删。要登录。
app.route('/api/tracks', tracks)

// 推荐与点评助手：草稿 / 当前内容 / 发布 / 撤回 + 服务器 AI 问答与初稿生成。要登录。
app.route('/api/reviews', reviews)
// 备份导入导出：追番 + 点评/推荐，用户自己留底或跨账号拿追番清单
app.route('/api/backup', backup)
app.route('/api/order-judge', orderJudge)
app.route('/api/order-judge-scope', orderJudgeScope)

app.route('/api/agent', agentGuest)
app.route('/api/agent', agentHistory)

// 稀饭在线观看「浏览器直连」可行性原型:probe 诊断 + 自包含试播页,
// 不登录、不碰 SPA。验证过就会长成①定位那一档的解析后端，或被判定要走服务器代理。
app.route('/api/xifan', xifan)

// Girigiri 在线观看：同样是服务端解析页面元数据、浏览器直连源 CDN，不中转视频。
app.route('/api/girigiri', girigiri)

// 新播放页（docs/design/播放页重写方案.md）：稀饭 / Girigiri 共用，全部经服务器代理；含阶段 0 测速页。先与旧播放页并存。
app.route('/api/player', player)

// 追番「搜索加番」默认只打**本地** BGM 动漫索引（bgm_index.db）和成功加番积累的补充表，
// 见 bgm/anime-index.ts / bgm/search-additions.ts。离线档每周更新，命中并不代表 BGM
// 刚刚新增的条目也在里面，所以前端把在线搜索做成用户可见的明确动作，而不是隐式兜底。
// `mode=online` 才会访问 BGM 在线搜索；这条路仍保留缓存 / 限速 / 冷却，且失败不重试
//（bgm/search-online.ts）。
// 全部番剧：只读离线索引和已补好的封面，浏览不会触发任何 BGM 请求
app.post('/api/catalog/performance', bodyLimit({ maxSize: 3072, onError: c => c.body(null, 413) }), async c => {
  if (rateLimited(`catalog-performance:${clientIp(c)}`, 6, 60_000)) return c.body(null, 429)
  const body: unknown = await c.req.json().catch(() => null)
  if (body && typeof body === 'object' && 'cover' in body) {
    const event = body.cover
    if (typeof event !== 'string' || !/^(bgm|file):-?\d{1,12}:(card|fan|preview|edit):(transport|http|decode|decoded|offline):([1-5]\d\d|0):(unknown|sw|network|reload|http|memory):[01]$/.test(event)) return c.body(null, 400)
    if (!rateLimited('catalog-cover:' + event, 1, 60_000)) {
      const [source, id, role, stage, status, cache, recovered] = event.split(':')
      console.info('[catalog:cover]', { source, id, role, stage, status, cache, recovered: recovered === '1' })
    }
    return c.body(null, 204)
  }
  const report = parseCatalogPerformance(body)
  if (!report) return c.body(null, 400)
  const ua = c.req.header('user-agent')?.slice(0, 200)
  console.info('[catalog:performance] ' + JSON.stringify({ ...report, ua }))
  if (!rateLimited('catalog-performance-sentry', 80, 3_600_000)) captureCatalogPerformance(report, ua)
  return c.body(null, 204)
})

app.get('/api/catalog', async (c) => {
  const session = await getSession(c)
  const admin = !!session && isAdminUid(session.uid)
  const restricted = canSeeRestrictedCatalog(session?.uid)
  const missingCovers = c.req.query('missingCovers') === '1'
  c.header('Cache-Control', 'no-store')
  if (missingCovers && !admin) return c.json({ error: '只有管理员能筛选无封面的番剧' }, 403)
  const tags = (key: string): string[] | null => {
    const raw = c.req.query(key)
    if (!raw) return []
    try {
      const value: unknown = JSON.parse(raw)
      if (!Array.isArray(value) || value.length > 5 || value.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 20)) return null
      return [...new Set((value as string[]).map(tag => tag.trim()))]
    } catch { return null }
  }
  const include = tags('include'), exclude = tags('exclude')
  if (!include || !exclude) return c.json({ error: '每组题材最多5个，每个1–20字' }, 400)
  const num = (key: string, fallback: number): number => {
    const value = Number(c.req.query(key))
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback
  }
  const maxEps = Number(c.req.query('maxEps') ?? 0)
  const finished = c.req.query('finished') ?? '0'
  if (!EPISODE_LIMITS.some(limit => limit === maxEps) || !['0', '1'].includes(finished)) return c.json({ error: '集数或播出状态条件不正确' }, 400)
  let around: number[] | undefined
  const rawAround = c.req.query('around')
  if (rawAround !== undefined) {
    if (rawAround.length > 256) return c.json({ error: '浏览位置不正确' }, 400)
    let ids: unknown
    try { ids = JSON.parse(rawAround) } catch { ids = null }
    if (!isCatalogPositionIds(ids)) return c.json({ error: '浏览位置不正确' }, 400)
    around = ids
  }
  const locate = (c.req.query('locate') ?? '').trim().slice(0, 80)
  const order = c.req.query('sort')
  const result = listCatalog({
    q: (c.req.query('q') ?? '').slice(0, 80),
    locate,
    year: num('year', 0),
    sort: isAnimeOrder(order) ? order : 'score',
    offset: num('offset', 0),
    limit: Math.min(Math.max(num('limit', 48), 1), 96),
    adult: !!session,
    admin,
    restricted,
    missingCovers,
    viewerId: session?.uid,
    include,
    exclude,
    maxEps,
    finished: finished === '1',
    around,
  })
  return c.json({ ...result, restrictedCatalog: restricted, ...(locate ? { locate } : {}) })
})

app.get('/api/catalog/:id/related', async c => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: '条目编号不正确' }, 400)
  const session = await getSession(c)
  c.header('Cache-Control', 'no-store')
  const result = relatedCatalog(id, canSeeRestrictedCatalog(session?.uid))
  return result ? c.json(result) : c.json({ error: '没有找到这部番' }, 404)
})

app.get('/api/catalog/:id/details', async (c) => {
  c.header('Cache-Control', 'no-store')
  const id = Number(c.req.param('id'))
  if (!isCatalogAnimeId(id)) return c.json({ error: '作品编号不正确', code: 'INVALID_CATALOG_ID' }, 400)
  const session = await getSession(c)
  const result = getCatalogDetails(id, canSeeRestrictedCatalog(session?.uid), session?.uid, !!session && isAdminUid(session.uid))
  if (!result.ready) return c.json({ error: '作品资料暂未就绪', code: 'CATALOG_NOT_READY' }, 409)
  if (!result.detail) return c.json({ error: '没有找到这部作品', code: 'CATALOG_NOT_FOUND' }, 404)
  const { catalogEpisodes } = await reconcileWatchEpisodes(id, result.indexedEpisodes)
  if (catalogEpisodes !== undefined) result.detail.item.eps = catalogEpisodes
  return c.json(result.detail)
})

app.get('/api/catalog/:id/shared', async c => {
  c.header('Cache-Control', 'no-store')
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  const row = findSharedAnime(Number(c.req.param('id')))
  if (!row) return c.json({ error: '没有找到这部作品' }, 404)
  if (row.author_id !== session.uid && !isAdminUid(session.uid)) return c.json({ error: '只有发布者或管理员可以编辑公开资料' }, 403)
  return c.json(sharedAnimeData(row))
})

app.put('/api/catalog/:id/shared', sharedAnimeBodyLimit, async c => {
  c.header('Cache-Control', 'no-store')
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  try {
    const id = Number(c.req.param('id'))
    const { fields, revision, cover } = await readSharedAnimeSubmission(c.req, session.uid)
    return c.json(updateSharedAnime.immediate(id, session.uid, isAdminUid(session.uid), revision, fields, cover))
  } catch (error) {
    if (error instanceof SharedAnimeError) return c.json({ error: error.message }, error.status)
    throw error
  }
})

app.get('/api/catalog/external-watch', async (c) => {
  c.header('Cache-Control', 'no-store')
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  const ids = configuredExternalWatchIds()
  return c.json({ ids: canSeeRestrictedCatalog(session.uid) ? ids : ids.filter(id => !isRestrictedIndexedAnime(id)) })
})

app.get('/api/catalog/:id/external-watch/:episode', async (c) => {
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: '作品编号不正确' }, 400)
  if (isRestrictedIndexedAnime(id) && !canSeeRestrictedCatalog(session.uid)) return c.json({ error: '没有找到这部作品' }, 404)
  const rawEpisode = c.req.param('episode')
  const episode = rawEpisode === 'current' ? currentWatchEpisode(session.uid, id) : Number(rawEpisode)
  if (!Number.isSafeInteger(episode) || episode < 1) return c.json({ error: '集数不正确' }, 400)
  const url = resolveExternalWatch(id, episode)
  if (!url) return c.html(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>暂时无法观看</title><h1>第 ${episode} 集暂无观看链接</h1><p>可以稍后再来，或在追番里调整集数</p><a href="/#/tracks">返回我的追番</a></html>`, 404)
  return c.redirect(url, 302)
})

async function catalogSubjectTarget(c: Context, edit: false | 'watch' | 'downloads' = false) {
  c.header('Cache-Control', 'no-store')
  const session = await getSession(c)
  const canEdit = !!session && isAdminUid(session.uid)
  if (edit && !canEdit) return session ? c.json({ error: '只有管理员能编辑' }, 403) : c.json({ error: '未登录' }, 401)
  const id = Number(c.req.param('id'))
  if (!isCatalogAnimeId(id)) return c.json({ error: '作品编号不正确', code: 'INVALID_CATALOG_ID' }, 400)
  const season = c.req.query('season')
  if (season !== undefined && !isSeasonKey(season)) return c.json({ error: '季度不合法' }, 400)
  const { ready, subject, indexedEpisodes } = downloadSubject(id, session?.uid, season, edit === 'watch' && canEdit)
  if (!ready) return c.json({ error: '作品资料暂未就绪', code: 'CATALOG_NOT_READY' }, 409)
  if (!subject) return c.json({ error: '没有找到这部作品', code: 'CATALOG_NOT_FOUND' }, 404)
  const manual = edit || (c.req.method === 'GET' && (c.req.query('source') ?? 'manual') === 'manual')
  const downloadPages = manual && session && id > 0 ? officialDownloadPages(id) : undefined
  return { id, subject, indexedEpisodes, session, season, panel: { canEdit, episodes: subject.item.eps, ...downloadPages } }
}

app.get('/api/catalog/:id/downloads', async (c) => {
  const source = c.req.query('source') ?? 'manual'
  const target = await catalogSubjectTarget(c)
  if (target instanceof Response) return target
  const rawKeywords = c.req.queries('keyword')
  if (rawKeywords && source !== 'garden') return c.json({ error: '关键词搜索仅适用于 AnimeGarden' }, 400)
  if (source === 'manual') return c.json({ ...readManual(target.id), ...target.panel })
  const page = Number(c.req.query('page') ?? 1)
  if ((source !== 'garden' && source !== 'ani' && source !== 'mikan') || !Number.isSafeInteger(page) || page < 1 || page > 1000 || (source === 'ani' && page !== 1)) return c.json({ error: '下载来源或页码不正确' }, 400)
  const keywords = rawKeywords && downloadKeywords(rawKeywords)
  if (typeof keywords === 'string') return c.json({ error: keywords }, 400)
  if (rateLimited(`catalog-downloads:${clientIp(c)}`, 60, 60_000)) {
    c.header('Retry-After', '60')
    return c.json({ error: '这一分钟查询下载资源的次数已用完' }, 429)
  }
  return c.json(await findDownloads(target.subject, source, page, keywords && { keywords, allowCandidates: !!target.session }))
})

// 管理员手改卡片：中文名、标签、封面。改的是全站共用的目录，不是某个用户自己的追番
const catalogAdmin = async (c: Context): Promise<{ id: number; uid: number } | Response> => {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  if (!isAdminUid(session.uid)) return c.json({ error: '只有管理员能编辑' }, 403)
  const id = Number(c.req.param('id'))
  return Number.isSafeInteger(id) && id > 0 ? { id, uid: session.uid } : c.json({ error: 'bgmId 不合法' }, 400)
}
const catalogEditFailed = (c: Context, error: unknown): Response => {
  if (error instanceof CatalogEditError) return c.json({ error: error.message, code: error.code }, error.status)
  throw error
}

app.get('/api/catalog/:id/external-watch', async (c) => {
  const target = await catalogSubjectTarget(c, 'watch')
  if (target instanceof Response) return target
  const review = await reconcileWatchEpisodes(target.id, target.indexedEpisodes)
  return c.json({ ...readExternalWatch(target.id, target.subject.item.eps), ...review })
})

app.put('/api/catalog/:id/external-watch', bodyLimit({ maxSize: 1024 * 1024, onError: c => c.json({ error: '链接内容太多' }, 413) }), async (c) => {
  const target = await catalogSubjectTarget(c, 'watch')
  if (target instanceof Response) return target
  const body: unknown = await c.req.json().catch(() => null)
  try {
    if (!target.session || !isAdminUid(target.session.uid)) return c.json({ error: '只有管理员能编辑' }, 403)
    const { item } = target.subject
    const saved = saveExternalWatch(target.id, body, target.session.uid, item.nameCn || item.name || '番剧', target.panel.episodes)
    return c.json({ ...saved, ...await reconcileWatchEpisodes(target.id, target.indexedEpisodes, true) })
  }
  catch (error) {
    if (error instanceof ExternalWatchError) return c.json({ error: error.message }, error.status)
    throw error
  }
})

app.put('/api/catalog/:id/downloads', bodyLimit({ maxSize: 1024 * 1024, onError: c => c.json({ error: '链接内容太多' }, 413) }), async (c) => {
  const target = await catalogSubjectTarget(c, 'downloads')
  if (target instanceof Response) return target
  const body: unknown = await c.req.json().catch(() => null)
  if (!target.session || !isAdminUid(target.session.uid)) return c.json({ error: '只有管理员能编辑' }, 403)
  const { item } = target.subject
  try { return c.json({ ...saveManual(target.id, target.panel.episodes, body, target.session.uid, item.nameCn || item.name || '番剧'), ...target.panel }) }
  catch (error) {
    if (error instanceof DownloadEditError) return c.json({ error: error.message }, error.status)
    throw error
  }
})

// 快捷题材的显示 / 隐藏：要注册在 /api/catalog/:id 之前，否则 genres 会被当成 bgmId
const genreAdmin = async (c: Context): Promise<number | Response> => {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  return isAdminUid(session.uid) ? session.uid : c.json({ error: '只有管理员能编辑' }, 403)
}
app.get('/api/catalog/genres', async (c) => {
  const actor = await genreAdmin(c)
  if (actor instanceof Response) return actor
  return c.json({ genres: listGenresForAdmin() })
})
app.put('/api/catalog/genres', async (c) => {
  const actor = await genreAdmin(c)
  if (actor instanceof Response) return actor
  const body = await c.req.json().catch(() => null) as { genres?: unknown } | null
  if (!isAdminUid(actor)) return c.json({ error: '只有管理员能编辑' }, 403)
  try { saveGenreVisibility(body?.genres, actor) } catch (error) { return catalogEditFailed(c, error) }
  return c.json({ genres: listGenresForAdmin() })
})

app.put('/api/catalog/:id', async (c) => {
  const target = await catalogAdmin(c)
  if (target instanceof Response) return target
  const { id } = target
  const body = await c.req.json().catch(() => null) as { nameCn?: unknown; tags?: unknown } | null
  if (!body) return c.json({ error: '请求格式不对' }, 400)
  if (!isAdminUid(target.uid)) return c.json({ error: '只有管理员能编辑' }, 403)
  try { saveCatalogText(id, { nameCn: body.nameCn, tags: body.tags }, target.uid) } catch (error) { return catalogEditFailed(c, error) }
  return c.json({ item: getCatalogItem(id) })
})

app.post('/api/catalog/:id/cover', async (c) => {
  const target = await catalogAdmin(c)
  if (target instanceof Response) return target
  const { id, uid } = target
  const file = (await c.req.parseBody().catch(() => null))?.file
  if (!(file instanceof File)) return c.json({ error: '没有收到图片' }, 400)
  try { await saveCatalogCover(id, file, uid) } catch (error) { return catalogEditFailed(c, error) }
  return c.json({ item: getCatalogItem(id) })
})

app.put('/api/catalog/:id/cover', async (c) => {
  const target = await catalogAdmin(c)
  if (target instanceof Response) return target
  const { id, uid } = target
  const body = await c.req.json().catch(() => null) as { url?: unknown } | null
  try { await saveCatalogCoverUrl(id, body?.url, uid) } catch (error) { return catalogEditFailed(c, error) }
  return c.json({ item: getCatalogItem(id) })
})

app.delete('/api/catalog/:id/cover', async (c) => {
  const target = await catalogAdmin(c)
  if (target instanceof Response) return target
  const { id, uid } = target
  try { await clearCatalogCover(id, uid) } catch (error) { return catalogEditFailed(c, error) }
  return c.json({ item: getCatalogItem(id) })
})

// 手动封面沿用条目的可见权限
app.get('/api/catalog/:id/cover-file', async (c) => {
  const id = Number(c.req.param('id'))
  if (!isCatalogAnimeId(id)) return c.json({ error: 'bgmId 不合法' }, 400)
  const rawOnly = wantsOriginalCover(c)
  c.header('Vary', 'Accept')
  if (isSharedAnimeId(id)) {
    c.header('Cache-Control', 'private, no-cache')
    const cover = readSharedAnimeCover(id, !!(await getSession(c)), c.req.header('If-None-Match'), !rawOnly)
    if (!cover) return c.json({ error: '没有封面' }, 404)
    if (cover.bytes === null) {
      c.header('ETag', c.req.header('If-None-Match') || `"${cover.revision}"`)
      return c.body(null, 304)
    }
    const served = rawOnly ? { mime: cover.mime, bytes: cover.bytes } : await getDerivedCoverThumb(cover.bytes, cover.mime)
    const converted = served.bytes !== cover.bytes
    c.header('ETag', converted ? `"${cover.revision}-w"` : `"${cover.revision}"`)
    c.header('Content-Type', served.mime)
    return c.body(new Uint8Array(served.bytes))
  }
  const publicCover = isPublicIndexedAnime(id)
  if (!publicCover) {
    c.header('Cache-Control', 'private, no-store')
    const session = await getSession(c)
    if (!canSeeRestrictedCatalog(session?.uid)) {
      const reason = session ? 'denied' : 'no-session'
      if (!rateLimited('cover-access', 12, 60_000) && !rateLimited('cover-access:' + reason + ':' + id, 1, 60_000)) {
        console.info('[catalog:cover]', { source: 'file', id, stage: reason, status: 404 })
      }
      return c.json({ error: '没有封面' }, 404)
    }
  }
  let cover
  try { cover = await readCatalogCover(id) } catch {
    c.header('Cache-Control', 'private, no-store')
    return c.json({ error: '封面来源暂时不可用' }, 502)
  }
  if (!cover) return c.json({ error: '没有封面' }, 404)
  const served = rawOnly ? { mime: cover.mime, bytes: cover.bytes } : await getDerivedCoverThumb(cover.bytes, cover.mime)
  c.header('Content-Type', served.mime)
  if (publicCover) c.header('Cache-Control', c.req.query('v') === String(cover.updatedAt) ? 'public, max-age=2592000, immutable' : 'private, max-age=604800')
  return c.body(new Uint8Array(served.bytes))
})

app.get('/api/search', async (c) => {
  const started = Date.now()
  const q = c.req.query('q') ?? ''
  // 只记有词的搜索；本地搜索正常是几十毫秒，日志里出现大数字就是服务端这一段慢
  const done = (source: string, hits: number): void => {
    if (q.trim()) console.log(`[search] q="${q.trim().slice(0, 40)}" source=${source} hits=${hits} server=${Date.now() - started}ms`)
  }
  const onlineRequested = c.req.query('mode') === 'online' || c.req.query('online') === '1'
  const st = indexStatus()
  c.header('Cache-Control', 'no-store')
  const session = await getSession(c)
  const adult = !!session
  const restricted = canSeeRestrictedCatalog(session?.uid)
  const shared = q.trim() ? searchSharedAnime(q, 30, adult).map(hit => ({ ...hit, cover: sharedAnimeCoverUrl(hit.bgmId) })) : []
  const ready = st.ready || sharedAnimeCount(adult) > 0

  // 在线搜索是独立入口：索引缺失、过期或已有本地结果都不影响用户主动去 BGM 查最新条目。
  if (onlineRequested) {
    const base = { ready, total: st.count, builtAt: st.builtAt }
    if (!q.trim()) return c.json({ ...base, source: 'online', data: [] })
    const online = await searchOnline(q)
    const hits = online.hits.filter(hit => !isProtectedAnime(hit.bgmId) && (restricted || !isRestrictedIndexedAnime(hit.bgmId)))
    done('online', hits.length)
    return c.json({ ...base, source: 'online', data: [...hits, ...shared], onlineError: online.error })
  }

  if (!st.ready) {
    const hostname = new URL(c.req.url).hostname
    const localRequest = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
    if (!shared.length && process.env.NODE_ENV !== 'production' && localRequest) {
      const deployed = await searchFromDeployedWeb(q)
      if (deployed) {
        done('dev-deployed', Array.isArray(deployed.data) ? deployed.data.length : 0)
        return c.json(deployed)
      }
    }
    done(ready ? 'local' : 'not-ready', shared.length)
    return c.json({ ready, data: shared, source: 'local' })
  }
  // builtAt/total 是给运维看的：q 传空就只回这两个数，等于一个「索引同步到哪天了」的健康检查
  const base = { ready: true, total: st.count, builtAt: st.builtAt }
  const local = searchAnime(q, 30, 0, undefined, restricted)
  if (local.length || !q.trim()) {
    done('local', local.length + shared.length)
    return c.json({ ...base, source: 'local', data: [...local, ...shared] })
  }
  const additions = searchAdditions(q, 30)
  const learned = restricted ? additions : additions.filter(hit => !isRestrictedIndexedAnime(hit.bgmId))
  if (learned.length) {
    done('learned', learned.length + shared.length)
    return c.json({ ...base, source: 'learned', data: [...learned, ...shared] })
  }
  done('local', shared.length)
  return c.json({ ...base, source: 'local', data: shared })
})

// 快慢搜索都记录 DOM 提交耗时；浏览器时钟只和同端日志关联，不能直接减服务端时间。
app.post('/api/search-log', async (c) => {
  const raw = (await c.req.text().catch(() => '')).slice(0, 1000)
  try {
    const b = JSON.parse(raw) as Record<string, unknown>
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : -1)
    const t = (v: unknown, max: number): string => String(v ?? '').replace(/[\r\n]/g, ' ').slice(0, max)
    console.log(`[search:client] q="${t(b.q, 40)}" mode=${t(b.mode, 10)} outcome=${t(b.outcome, 10)} client=${n(b.ms)}ms`)
    if (b.outcome === 'committed') console.log('[search:display]', JSON.stringify({
      q: t(b.q, 40), mode: t(b.mode, 10), startedAt: n(b.startedAt),
      inputWaitMs: n(b.inputWaitMs), readyMs: n(b.readyMs), sortMs: n(b.sortMs), commitMs: n(b.ms), count: n(b.count),
    }))
  } catch {
    /* 上报格式不对就丢，日志接口不该产生新错误 */
  }
  return c.body(null, 204)
})

app.post('/api/request-log', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  if (body && typeof body.path === 'string' && /^\/api\/[a-z/-]{1,80}$/.test(body.path)) {
    const outcome = ['ok', 'timeout', 'failed'].includes(String(body.outcome)) ? body.outcome : 'unknown'
    const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null
    const timing = body.timing && typeof body.timing === 'object' ? body.timing as Record<string, unknown> : {}
    console.warn('[request:client]', JSON.stringify({
      path: body.path, outcome, status: number(body.status), ms: number(body.ms), startedAt: number(body.startedAt),
      reason: typeof body.reason === 'string' ? body.reason.replace(/[\r\n]/g, ' ').slice(0, 240) : '',
      requestId: /^[a-f0-9-]{36}$/.test(String(body.requestId)) ? body.requestId : null,
      headersMs: number(body.headersMs), bodyMs: number(body.bodyMs),
      visibility: body.visibility === 'hidden' ? 'hidden' : 'visible', online: body.online === true,
      dnsMs: number(timing.dnsMs), connectMs: number(timing.connectMs), waitMs: number(timing.waitMs), receiveMs: number(timing.receiveMs),
      transferBytes: number(timing.transferBytes), protocol: ['h2', 'h3', 'http/1.1'].includes(String(timing.protocol)) ? timing.protocol : '',
    }))
  }
  return c.body(null, 204)
})

function calendarDownloads(days: CalendarWeekday[]) {
  return days.map(day => ({
    ...day,
    items: day.items.map(item => isRestrictedIndexedAnime(item.id) ? { ...item, downloadBlocked: true } : item),
  }))
}

app.get('/api/calendar', async (c) => {
  c.header('Cache-Control', 'no-store')
  const since = Number(c.req.query('since'))
  const knownAt = Number.isSafeInteger(since) && since > 0 ? since : undefined
  try {
    const snapshot = c.req.query('snapshot') === '1'
    const manual = !snapshot && c.req.query('force') === '1'
    const session = manual ? await getSession(c) : null
    const result = snapshot ? cachedCalendar() : await getCalendar(
      !manual ? undefined : session && isAdminUid(session.uid)
        ? { admin: true }
        : { admin: false, uid: session?.uid ?? null, ip: clientIp(c) },
    )
    if (!result || (knownAt !== undefined && result.updatedAt === knownAt && result.fromCache && !result.scheduleWarning)) {
      return c.body(null, 204)
    }
    return c.json({ ...result, data: calendarDownloads(result.data) })
  } catch (err) {
    const message = err instanceof Error ? err.message : '未知错误'
    return c.json({ error: message }, 502)
  }
})

// 往期周历：每个季度一份 BGM 周历快照，从接入起往后存。本季还在随周历更新，其余季度已冻结。
app.get('/api/calendar/seasons', (c) => {
  // 目录随快照增长，不让浏览器 / 边缘缓存把「还没有」固定住
  c.header('Cache-Control', 'no-cache')
  return c.json({ seasons: listSeasons() })
})

app.get('/api/calendar/seasons/:key', async (c) => {
  const key = c.req.param('key')
  if (!isSeasonKey(key)) return c.json({ error: '季度不合法' }, 400)
  const current = key === seasonKeyOf(Date.now())
  let snapshot = getSeason(key)
  if (!snapshot && isBackfillable(key)) {
    try {
      snapshot = await deriveSeason(key)
    } catch (error) {
      console.warn(`[calendar-history] 补 ${key} 失败:`, error instanceof Error ? error.message : error)
      c.header('Cache-Control', 'no-store')
      return c.json({ error: error instanceof Error ? error.message : '补这一季时出了问题' }, 502)
    }
  }
  if (!snapshot) return c.json({ error: '这个季度还没有周历记录' }, 404)
  c.header('Cache-Control', current ? 'public, max-age=300' : 'public, max-age=86400')
  return c.json({ key, data: calendarDownloads(snapshot.data), updatedAt: snapshot.updatedAt, current, derived: snapshot.derived })
})

// 封面代理 —— BGM 图床 lain.bgm.tv 在国内被墙，国内免魔法用户浏览器直连拿不到（实测大陆机 curl
// BGM 超时）。由海外服务器代取再回传。**路径式**：前端把 `https://lain.bgm.tv/pic/...` 重写成
// `/api/cover/pic/...`，URL 里**不出现 bgm.tv** —— 否则 HTTP 明文下 GFW 看到 `bgm.tv` 会把请求
// RST（实测：手机端 /api/cover?u=…bgm.tv 全 499、随后整个 IP:80 被临时封）。host 写死 lain.bgm.tv、
// 路径按白名单放行，杜绝 SSRF。封面 URL 自带内容 hash、不变 → 长缓存。
//
// 两种形态都要过：`/pic/...`（原图）和 `/r/<宽>/pic/...`（图床按宽度实时缩放，周历在用，
// 见 shared/cover-image.ts）。仍然只认 `pic/` 那一段，不放行图床上的任意路径。
const COVER_PATH_RE = /^\/(r\/\d{2,4}\/)?pic\//
const subjectCovers = new Map<number, { path: string; at: number }>()
const subjectCoverRequests = new Map<number, Promise<string>>()

// 旧同步记录可能带已失效的百科图床；只为这些 BGM 条目取官方封面，不改用户保存的数据。
app.get('/api/subject-cover/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return c.text('invalid subject', 400)
  c.header('Cache-Control', 'no-store')
  if (isRestrictedIndexedAnime(id) && !canSeeRestrictedCatalog((await getSession(c))?.uid)) return c.text('no cover', 404)
  if (isProtectedAnime(id)) return c.text('no cover', 404)
  const localPath = cachedSubjectCoverPath(id)
  if (localPath) return c.redirect(localPath)
  const version = indexStatus().builtAt
  const cached = subjectCovers.get(id)
  if (cached && cached.at >= version && Date.now() - cached.at < 3600_000) return c.redirect(cached.path)
  let request = subjectCoverRequests.get(id)
  if (!request) {
    request = scheduleBgmMetadataRequest(async () => {
      const subjectUrl = `https://api.bgm.tv/v0/subjects/${id}`
      let response: Response
      try {
        response = await fetch(subjectUrl, {
          headers: { 'User-Agent': 'MapleTools-Web/0.1 (https://github.com/AlcMaple/tools)' },
          signal: AbortSignal.timeout(10_000),
        })
      } catch (error) {
        noteBgmRequest(subjectUrl, null)
        throw error
      }
      noteBgmRequest(subjectUrl, response.status)
      if (response.status === 429) noteMetadataRateLimit()
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`BGM HTTP ${response.status}`)
      }
      const data = await response.json() as { images?: Record<string, string> }
      const url = new URL(bgmCoverUrl(data.images ?? {}))
      if (url.hostname !== 'lain.bgm.tv' || !COVER_PATH_RE.test(url.pathname)) throw new Error('BGM cover missing')
      const path = `/api/cover${bgmDisplayPath(url.pathname)}`
      if (subjectCovers.size >= 128) subjectCovers.delete(subjectCovers.keys().next().value!)
      if (isProtectedAnime(id) || indexStatus().builtAt !== version) throw Error('已暂停自动更新封面')
      subjectCovers.set(id, { path, at: Date.now() })
      return path
    })
    subjectCoverRequests.set(id, request)
  }
  try {
    const path = await request
    return isProtectedAnime(id) ? c.text('no cover',404) : c.redirect(path)
  } catch (error) {
    console.warn(`[cover] subject=${id}`, error)
    return c.text(error instanceof CoverError ? error.message : 'subject cover unavailable', error instanceof CoverError ? 503 : 502)
  } finally {
    if (subjectCoverRequests.get(id) === request) subjectCoverRequests.delete(id)
  }
})

app.get('/api/cover/*', async (c) => {
  const path = c.req.path.replace(/^\/api\/cover/, '')
  if (!COVER_PATH_RE.test(path)) return c.text('forbidden', 403)
  try {
    const thumb = path.startsWith('/r/')
    const preview = !thumb && c.req.query('preview') === '1'
    if (thumb || preview) c.header('Vary', 'Accept')
    const webp = (thumb || preview) && !wantsOriginalCover(c)
    const image = preview && webp ? await getBgmPreview(path) : await getBgmCover(path, 'high', webp)
    c.header('X-Cover-Source', image.source)
    c.header('Content-Type', image.contentType)
    c.header('Cache-Control', 'public, max-age=2592000, immutable')
    return c.body(image.body)
  } catch (error) {
    console.warn(`[cover] 代取失败 ${path}:`, error instanceof Error ? error.message : error)
    c.header('Cache-Control', 'no-store')
    const status = error instanceof CoverError ? error.status : 502
    return c.text(error instanceof CoverError ? error.message : 'fetch failed', status as 404 | 502 | 503)
  }
})

// `/api` 是封闭的系统命名空间：未知接口始终返回 JSON 404，不能继续落进 node.ts 的
// SPA index.html 兜底。这样客户端不会把一张页面误认成接口成功，也不会让未来的页面路由
// 或用户标识参与 API 路径匹配。
const apiNotFound = (c: Context) => c.json({ error: '接口不存在' }, 404)
app.all('/api', apiNotFound)
app.all('/api/*', apiNotFound)

export default app
