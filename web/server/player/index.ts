// 稀饭 / Girigiri 共用 ArtPlayer；Girigiri HLS 优先直连，直连受限时也能用本站的签名中转
//
// 历史重写取舍见 docs/design/播放页重写方案.md，后续直连调整见 docs/devlog/2026-在线观看.md；
// 阶段 0 真机实测（同文档第三节）：VPS → 手机单连接 4.9Mbps，多连接零收益，所以纯 mp4 透传即可。
//
//   GET  /api/player/page?src=xifan|girigiri&id=&ep=[&bgmId=]   → 播放页
//   GET  /api/player/playlist?src&id&ep                          → 统一结构：{ title, lines, first, eps }
//   GET  /api/player/resolve?src&id&ep&source                    → 用户手动点线路时解析那一条
//   POST /api/player/prefetch-next?src&id&ep                     → 看到约 70% 时让服务器预取下一集（稀饭 mp4）
//   GET  /api/player/stream?u&s[&range]                          → mp4：moov 在尾部的先改成虚拟 faststart（faststart.ts）；
//                                                                 底下源站 mp4 边下边播落盘（disk.ts），太大的才走 stream.ts
//   GET  /api/player/hls?u&s                                     → m3u8：拉回来把分片 / 子表 / key 改写成本站地址
//   GET  /api/player/seg?u&s                                     → HLS 分片 / key 的单连接透传（不做 mp4 那套 total 探测）
//   GET  /api/player/vendor/artplayer.js|hls.js                  → 自托管（CSP 只放行 self；国内也拉不到 CDN）
//   GET  /api/player/line-status                                 → 线路观测页：各线路速度、7 天条块、我的贡献
//   POST /api/player/line-speed                                  → 直连测速样本进全站共享速度表（line-speed.ts）
//   POST /api/player/client-log                                  → 页面日志回终端 + Sentry
//
// 媒体地址一律带 HMAC 签名 s：只有本服务器解析层产出的地址才会被代理，不需要维护域名白名单，
// 也不会变成任何人都能用的开放代理。密钥用 AUTH_SECRET（持久），重启不作废正在播的链接。

import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { measureSegment, transferRates } from './transfer'
import { Readable } from 'node:stream'
import { Agent, request, type Dispatcher } from 'undici'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { getSession } from '../auth'
import { AUTH_SECRET } from '../secrets'
import { playerPageSecurity, renderNonce } from '../security'
import { bodyLimit } from 'hono/body-limit'
import { acceptPlayerLog } from './diagnostics'
import { captureClientLog } from '../monitoring'
import { sanitizeSentryUser } from '../../shared/sentry-user'
import { parsePlayerBgmId, playerEpOffset, playerSourceOptions, serializePlayerSources, type WebPlayerSource } from '../player-sources'
import { serveStream } from '../xifan/stream'
import { schedulePrefetch, serveFromDisk, warmDisk } from '../xifan/disk'
import { canProxy } from '../xifan/proxy-hosts'
import * as xifan from '../xifan/resolve'
import * as girigiri from '../girigiri/resolve'
import { GirigiriError } from '../girigiri/api'
import { XifanTimeout } from '../xifan/next'
import { XifanResolveError } from '../xifan/resolve'
import { XifanLocalRateLimitError, XifanUpstreamError } from '../xifan/session'
import probe from './probe'
import { layoutOf, serveFaststart, tailBlocks } from './faststart'
import { PLAY_PAGE } from './page'
import { lineStatus, noteLineHost, noteLineNames, noteSample, speedsFor } from './line-speed'

const player = new Hono()
player.route('/', probe)

// ——— 统一解析层 ———

interface Line { source: number; name: string }
interface PlayLine { source: number; kind: 'mp4' | 'hls'; url: string; s: string }
interface Playlist { title: string; lines: Line[]; first: PlayLine | null; eps: number[]; epLabels?: Record<number, string>; speeds: Record<number, number> }

function sign(url: string): string {
  return createHmac('sha256', AUTH_SECRET).update('player-media:' + url).digest('base64url').slice(0, 32)
}
function verifySigned(url: string, s: string): boolean {
  const expect = sign(url)
  return s.length === expect.length && timingSafeEqual(Buffer.from(s), Buffer.from(expect))
}
function signed(line: { source: number; kind: 'mp4' | 'hls'; url: string } | null): PlayLine | null {
  return line ? { source: line.source, kind: line.kind, url: line.url, s: sign(line.url) } : null
}

function parseSrc(c: Context): { src: WebPlayerSource; id: string; ep: number } | Response {
  const src = c.req.query('src')
  const ep = Number(c.req.query('ep') ?? '1')
  if (src !== 'xifan' && src !== 'girigiri') return c.json({ error: 'src 不合法' }, 400)
  if (!Number.isInteger(ep) || ep < 1) return c.json({ error: 'ep 不合法' }, 400)
  const raw = (c.req.query('id') ?? '').trim()
  if (src === 'xifan' && !/^\d+$/.test(raw)) return c.json({ error: 'animeId 不合法' }, 400)
  const id = src === 'girigiri' ? raw.toUpperCase() : raw
  if (src === 'girigiri' && !girigiri.isGirigiriId(id)) return c.json({ error: 'girigiriId 不合法' }, 400)
  return { src, id, ep }
}

async function playlistOf(src: WebPlayerSource, id: string, ep: number, uid: number): Promise<Playlist> {
  if (src === 'xifan') {
    const p = await xifan.getPlaylist(id, ep, uid)
    if (p.first) noteLineHost(src, p.first.source, p.first.url)
    noteLineNames(src, p.lines)
    return { title: p.title, lines: p.lines, first: signed(p.first), eps: p.eps, speeds: speedsFor(src, p.lines) }
  }
  const p = await girigiri.getPlaylist(id, ep)
  if (p.first) noteLineHost(src, p.first.source, p.first.url)
  return { title: p.title, lines: p.lines, first: signed(p.first), eps: p.eps, epLabels: p.epLabels, speeds: speedsFor(src, p.lines) }
}

async function lineOf(src: WebPlayerSource, id: string, ep: number, source: number, uid: number): Promise<PlayLine | null> {
  const line = src === 'xifan' ? await xifan.resolveLine(id, ep, source, uid) : await girigiri.resolveLine(id, ep, source)
  if (line) noteLineHost(src, line.source, line.url)
  return signed(line)
}

// 已知 code 原样透出（AGENTS.md：兜底文案只给未知错误）。
function resolveFailure(c: Context, error: unknown): Response {
  const message = error instanceof Error ? error.message : '解析失败'
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
  console.error('[player] 解析失败: ' + message + (cause ? ' | cause=' + String(cause) : ''))
  if (error instanceof XifanTimeout) {
    return c.json({ error: message, code: 'XIFAN_' + error.stage + '_TIMEOUT' }, 504)
  }
  if (error instanceof XifanResolveError) {
    return c.json({ error: message, code: error.code }, error.code === 'XIFAN_AUTH_REQUIRED' ? 401 : 403)
  }
  if (error instanceof XifanLocalRateLimitError || error instanceof xifan.XifanBusyError) {
    c.header('Retry-After', String(error.retryAfterSec))
    return c.json({ error: message, code: 'RATE_LIMITED' }, 429)
  }
  if (error instanceof XifanUpstreamError) {
    if (error.retryAfterSec !== null) c.header('Retry-After', String(error.retryAfterSec))
    return c.json({ error: message, code: 'UPSTREAM_' + error.status, upstreamStatus: error.status }, error.status === 429 ? 429 : 502)
  }
  if (error instanceof GirigiriError) {
    return c.json({ error: message, code: error.code, upstreamStatus: error.upstreamStatus }, error.upstreamStatus === 429 ? 429 : 502)
  }
  // undici 连不上源站时只抛一句「fetch failed」，原因在 cause 里。原样透给页面，用户分不清是本站坏了还是源站连不上
  if (error instanceof TypeError && message === 'fetch failed') {
    const site = c.req.query('src') === 'girigiri' ? 'Girigiri' : '稀饭'
    const detail = String(cause ?? '')
    const why = /timeout/i.test(detail) ? '连接超时' : /closed|reset|terminated/i.test(detail) ? '连接被断开' : '连不通'
    return c.json({ error: `本站连不上 ${site}（${why}），稍后点重试`, code: 'UPSTREAM_UNREACHABLE' }, 502)
  }
  return c.json({ error: message }, 502)
}

player.get('/playlist', async (c) => {
  const args = parseSrc(c)
  if (args instanceof Response) return args
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录', code: 'AUTH_REQUIRED' }, 401)
  c.header('Cache-Control', 'no-store')
  try {
    if (args.src === 'xifan' && c.req.query('catalog') === '1') {
      return c.json(await xifan.getCatalog(args.id, args.ep, session.uid))
    }
    const playlist = await playlistOf(args.src, args.id, args.ep, session.uid)
    // 播放器拿到地址到发第一个 Range 之间有几秒空档，先把 mp4 结构（尾部 moov）拉好。
    if (playlist.first?.kind === 'mp4') {
      void layoutOf(playlist.first.url)
      if (canProxy(playlist.first.url)) warmDisk(playlist.first.url, new URL(playlist.first.url).pathname.slice(-40))
    }
    return c.json(playlist)
  } catch (error) {
    return resolveFailure(c, error)
  }
})

// 下一集预取由播放页在看到约 70% 时发一次触发，不在打开播放列表时登记：打开页面不等于会看下去，
// 早先 /playlist 一打开就排队，只点开不看的人也会让服务器白下一整集（单集最大 1.5GB）。
// 只发一次、不心跳；失败不重试，下一集照常现拉，代价只是起播慢一点。
player.post('/prefetch-next', async (c) => {
  const args = parseSrc(c)
  if (args instanceof Response) return args
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录', code: 'AUTH_REQUIRED' }, 401)
  if (args.src !== 'xifan') return c.json({ ok: false, code: 'PREFETCH_UNSUPPORTED' })
  const { id, ep } = args
  const next = ep + 1
  schedulePrefetch(session.uid, `xifan:${id}:${next}`, async () => {
    const p = await xifan.getPlaylist(id, next, session.uid)
    if (!p.eps.includes(next)) return null
    return p.first?.kind === 'mp4' && canProxy(p.first.url) ? p.first.url : null
  })
  return c.json({ ok: true })
})

player.get('/resolve', async (c) => {
  const args = parseSrc(c)
  if (args instanceof Response) return args
  const source = Number(c.req.query('source') ?? '0')
  if (!Number.isInteger(source) || source < 1) return c.json({ error: 'source 不合法' }, 400)
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录', code: 'AUTH_REQUIRED' }, 401)
  c.header('Cache-Control', 'no-store')
  try {
    const line = await lineOf(args.src, args.id, args.ep, source, session.uid)
    return line ? c.json(line) : c.json({ error: '此线路解析不到（可能此线路没有这一集）', code: 'LINE_EMPTY' }, 404)
  } catch (error) {
    return resolveFailure(c, error)
  }
})

// ——— 媒体代理 ———

async function signedMedia(c: Context): Promise<{ url: string; uid: number } | Response> {
  const u = c.req.query('u') ?? ''
  const s = c.req.query('s') ?? ''
  if (!u || !s) return c.json({ error: '缺少 u / s' }, 400)
  let parsed: URL
  try { parsed = new URL(u) } catch { return c.json({ error: '地址不合法' }, 400) }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return c.json({ error: '地址不合法' }, 400)
  if (!verifySigned(u, s)) return c.json({ error: '地址签名不对' }, 403)
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  return { url: parsed.toString(), uid: session.uid }
}

// 每条媒体请求结束时打一行：手机按什么顺序要了哪段、拿到多少、多久。拖进度后的「断开 → 补小请求 → 回来重连」
// 只有这份序列能还原，之后才能在本机按同样的顺序重放复现（docs/web/网页移动端问题复现调试通用指南.md）。
function logged(body: ReadableStream<Uint8Array> | null, range: string, status: number, startedAt: number): ReadableStream<Uint8Array> | null {
  if (!body) {
    console.log(`[player:req] range=${range} status=${status} sent=0KB ${Date.now() - startedAt}ms end=empty`)
    return null
  }
  const raw = body as unknown
  const web = raw instanceof Readable ? Readable.toWeb(raw) as ReadableStream<Uint8Array> : body
  let sent = 0
  let firstMs = -1
  let ended = false
  const done = (how: string): void => {
    if (ended) return
    ended = true
    console.log(`[player:req] range=${range} status=${status} first=${firstMs}ms sent=${(sent / 1024).toFixed(0)}KB ${Date.now() - startedAt}ms end=${how}`)
  }
  const reader = web.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      try {
        const { done: fin, value } = await reader.read()
        if (fin) { done('done'); ctl.close(); return }
        if (firstMs < 0) firstMs = Date.now() - startedAt
        sent += value.length
        ctl.enqueue(value)
      } catch (error) {
        done('error:' + (error instanceof Error ? error.message : String(error)))
        ctl.error(error)
      }
    },
    cancel(reason) { done('cancel'); return reader.cancel(reason) },
  })
}

player.get('/stream', async (c) => {
  const media = await signedMedia(c)
  if (media instanceof Response) return media
  const range = c.req.header('range') ?? '-'
  const startedAt = Date.now()
  try {
    // 只有允许落盘的源站先查磁盘；其余直接走流式代理。
    const origin = async (range: string | undefined) =>
      (canProxy(media.url) ? await serveFromDisk(media.url, new URL(media.url).pathname.slice(-40), range) : null)
      ?? await serveStream(media.url, range, true)
    const layout = await layoutOf(media.url)
    const r = layout ? await serveFaststart(layout, c.req.header('range'), origin) : await origin(c.req.header('range'))
    return new Response(logged(r.body, range, r.status, startedAt), { status: r.status, headers: r.headers })
  } catch (error) {
    console.error(`[player] stream 失败 range=${range}: ` + (error instanceof Error ? error.message : error))
    return c.json({ error: error instanceof Error ? error.message : '代理失败' }, 502)
  }
})

// 本地缓存起播前要的尾部整块（含 moov）：服务端多连接拉比手机单连接稳（11-02 乱马 ep4 手机直连拉尾部断流，22 秒后报错），
// moov 那段打开播放列表时已经顺手拉过（layoutOf 有缓存）。没有尾部索引的文件回 204，手机照常直连
player.get('/moov', async (c) => {
  const media = await signedMedia(c)
  if (media instanceof Response) return media
  try {
    const layout = await layoutOf(media.url)
    if (!layout) return new Response(null, { status: 204 })
    const tail = await tailBlocks(media.url, layout, Number(c.req.query('from')))
    return new Response(new Uint8Array(tail), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(tail.length), 'X-Total': String(layout.total), 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('[player] moov 失败: ' + (error instanceof Error ? error.stack : error))
    return c.json({ error: error instanceof Error ? error.message : '读取索引失败' }, 502)
  }
})

const UPSTREAM_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
}
const segAgent = new Agent({ connections: 16, connectTimeout: 10_000, headersTimeout: 15_000, bodyTimeout: 30_000 })

function upstreamFailure(c: Context, kind: string, res: Dispatcher.ResponseData, trace = '') {
  // 仍以网关错误返回，避免把源站 401 当成本网站登录过期
  const status = res.statusCode
  void res.body.dump({ limit: 0 }).catch(error => console.warn('[player] 结束上游错误响应失败', error))
  console.warn(`[player] 上游${kind}状态 ${status}${trace}`)
  c.header('X-Upstream-Status', String(status))
  c.header('Cache-Control', 'no-store')
  return c.json({ error: `上游${kind}状态 ${status}` }, 502)
}

function proxied(kind: 'hls' | 'seg', absolute: string): string {
  return `/api/player/${kind}?u=${encodeURIComponent(absolute)}&s=${sign(absolute)}`
}

// m3u8 里的每一条地址都改成本站：子播放表走 /hls，分片和 key 走 /seg。
// 相对地址按 playlist 自己的 URL 解析成绝对地址后再签名；签名跟着绝对地址走，播放器拿到的就是完整链接。
function rewritePlaylist(text: string, base: string): string {
  const abs = (ref: string): string => { try { return new URL(ref, base).toString() } catch { return ref } }
  return text.split('\n').map((raw) => {
    const line = raw.trim()
    if (!line) return raw
    if (line.startsWith('#')) {
      return raw.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
        const a = abs(uri)
        return `URI="${/\.m3u8(?:$|[?#])/i.test(a) ? proxied('hls', a) : proxied('seg', a)}"`
      })
    }
    const a = abs(line)
    return /\.m3u8(?:$|[?#])/i.test(a) ? proxied('hls', a) : proxied('seg', a)
  }).join('\n')
}

player.get('/hls', async (c) => {
  const media = await signedMedia(c)
  if (media instanceof Response) return media
  try {
    const res = await request(media.url, { dispatcher: segAgent, method: 'GET', maxRedirections: 5, headers: UPSTREAM_HEADERS, signal: c.req.raw.signal })
    if (res.statusCode !== 200) return upstreamFailure(c, '播放表', res)
    const text = await res.body.text()
    if (!text.startsWith('#EXTM3U')) return c.json({ error: '上游返回的不是 m3u8' }, 502)
    return c.body(rewritePlaylist(text, media.url), 200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'no-store',
    })
  } catch (error) {
    // 播放器自己取消的（拖进度时成批发出又取消）不是失败；记下来只会让人以为源站出错
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
    console.error('[player] hls 失败: ' + (error instanceof Error ? error.message : error))
    return c.json({ error: error instanceof Error ? error.message : 'm3u8 代理失败' }, 502)
  }
})

player.get('/transfer', async (c) => {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录' }, 401)
  c.header('Cache-Control', 'private, no-store')
  return c.json({ rates: transferRates(session.uid, c.req.header('X-Playback-Id')) })
})

player.get('/seg', async (c) => {
  const media = await signedMedia(c)
  if (media instanceof Response) return media
  const headers: Record<string, string> = { ...UPSTREAM_HEADERS }
  const range = c.req.header('range')
  if (range) headers.Range = range
  const id = c.req.header('X-Playback-Id')
  const started = Date.now()
  const transfer = id && /^[a-f0-9]{32}$/.test(id) ? id.slice(0, 12) : '-'
  const trace = () => ` transfer=${transfer} host=${new URL(media.url).hostname} elapsedMs=${Date.now() - started}`
  try {
    // 播放器断开就中止上游：hls.js 拖进度条时会一口气发出又取消几十个分片，不中止的话上游响应没人读，
    // 连接卡在 segAgent 里，16 条占满后新分片和 m3u8 全排队到超时
    // （2026-10-12 真机：Girigiri 拖到 4:50 后报 fragLoadTimeOut，重载后 manifestLoadTimeOut，服务器上留着 4 条
    // 各积压几百 KB 的上游连接）。
    const res = await request(media.url, { dispatcher: segAgent, method: 'GET', maxRedirections: 5, headers, signal: c.req.raw.signal })
    if (res.statusCode !== 200 && res.statusCode !== 206) return upstreamFailure(c, '分片', res, trace())
    const out: Record<string, string> = { 'Cache-Control': 'private, max-age=3600', 'X-Accel-Buffering': 'no' }
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = res.headers[h]
      if (typeof v === 'string') out[h] = v
    }
    res.body.once('error', (error) => {
      if (!c.req.raw.signal.aborted) console.warn(`[player] 分片响应中断 HTTP ${res.statusCode}${trace()}`, error)
    })
    return new Response(measureSegment(res.body, media.uid, id), { status: res.statusCode, headers: out })
  } catch (error) {
    if (c.req.raw.signal.aborted) {
      if (Date.now() - started >= 10000) console.log('[player] 分片等待响应头时客户端取消' + trace())
      return new Response(null, { status: 499 })
    }
    console.error('[player] 分片未收到响应头' + trace(), error)
    return c.json({ error: error instanceof Error ? error.message : '分片代理失败' }, 502)
  }
})

// ——— 自托管前端依赖 ———

const vendorCache = new Map<string, string>()
const resolvePackage = createRequire(import.meta.url).resolve
const VENDOR = new Map([
  ['artplayer.js', resolvePackage('artplayer')],
  ['hls.js', resolvePackage('hls.js/dist/hls.min.js')],
  // 播放页专用的浏览器监控 bundle，由 npm run build 第二步产出（scripts/build-player-monitor.ts）。
  // **dev 下 dist 不存在是正常的**，发一段空脚本让页面照常跑（页面里所有 playerMonitor 调用都判了空）。
  ['monitor.js', fileURLToPath(new URL('../../dist/player-monitor.js', import.meta.url))],
])
player.get('/vendor/:file', (c) => {
  const file = c.req.param('file')
  const path = VENDOR.get(file)
  if (!path) return c.body(null, 404)
  let js = vendorCache.get(file)
  if (js === undefined) {
    try { js = readFileSync(path, 'utf8') } catch {
      if (file !== 'monitor.js') return c.body(null, 404)
      js = '/* player monitor not built (dev) */'
    }
    vendorCache.set(file, js)
  }
  c.header('Content-Type', 'application/javascript; charset=utf-8')
  c.header('Cache-Control', 'public, max-age=86400')
  return c.body(js)
})

// ——— 日志：页面里发生的事只有浏览器知道，打回终端（AGENTS.md：用户只看终端）———
const CLIENT_LOG_MAX = 768
// 直连下载测速样本（line-speed.ts），每个用户 4 秒最多收一个
player.get('/line-status', async (c) => {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录', code: 'AUTH_REQUIRED' }, 401)
  return c.json(lineStatus(session.uid))
})

player.post('/line-speed', async (c) => {
  const session = await getSession(c)
  if (!session) return c.json({ error: '未登录', code: 'AUTH_REQUIRED' }, 401)
  let body: unknown
  try { body = await c.req.json() } catch { return c.json({ error: '请求体不是 JSON' }, 400) }
  const o = body && typeof body === 'object' ? body as { src?: unknown; host?: unknown; bps?: unknown } : {}
  if (typeof o.src !== 'string' || typeof o.host !== 'string' || typeof o.bps !== 'number') return c.json({ error: '参数不合法' }, 400)
  return noteSample(session.uid, o.src, o.host, o.bps) ? c.body(null, 204) : c.json({ error: '未知源站或速度不合法', code: 'UNKNOWN_HOST' }, 400)
})

player.post('/client-log', bodyLimit({ maxSize: 16384, onError: c => c.body(null, 413) }), async (c) => {
  let body: unknown
  try { body = await c.req.json() } catch { return c.body(null, 204) }
  const o = body && typeof body === 'object' ? body as { msg?: unknown; tape?: unknown; sdk?: unknown } : {}
  const msg = typeof o.msg === 'string' ? o.msg.slice(0, CLIENT_LOG_MAX) : ''
  const tape = Array.isArray(o.tape) ? o.tape.slice(-40).map((l) => String(l).slice(0, 120)) : undefined
  if (msg) {
    // 带时间和 IP：pm2 日志本身没时间戳，事后只能靠这两样去对 nginx 访问日志里同一时段的 rt=（真实到手速度）
    const ip = c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? '-'
    if (!acceptPlayerLog(msg)) return c.body(null, 204)
    console.log(`[player:client] ${new Date().toISOString()} ip=${ip} ` + msg)
    if (tape?.length) console.log('[player:client]   tape: ' + tape.join(' | '))
    // 只有带胶片的（=出错诊断）才进 Sentry；「mount line=2」这种面包屑只留终端，不然 Issues 里全是 Info 噪音。
    if (!o.sdk && tape?.length) captureClientLog(msg, c.req.header('user-agent'), tape)
  }
  return c.body(null, 204)
})

// ——— 页面 ———

const INLINE_JSON_ESCAPES: Record<string, string> = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029' }
function inlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (ch) => INLINE_JSON_ESCAPES[ch]!)
}

player.get('/page', async (c) => {
  const session = await getSession(c)
  // 这是给浏览器打开的页面，不是接口：会话过期（后台挂久了刷新回来）时回 JSON 只会让整页变成一行黑底白字。
  if (!session) return c.redirect('/#/tracks')
  const args = parseSrc(c)
  if (args instanceof Response) return args
  const bgmIdRaw = c.req.query('bgmId')
  const bgmId = parsePlayerBgmId(bgmIdRaw)
  if (bgmIdRaw && bgmId == null) return c.json({ error: 'bgmId 不合法' }, 400)
  c.header('Cache-Control', 'no-store')
  const dsn = process.env.PLAYER_SENTRY_DSN?.trim() ?? ''
  const monitor = {
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development',
    release: process.env.SENTRY_RELEASE || '',
    ...(dsn ? { user: sanitizeSentryUser(session) } : {}),
  }
  const page = renderNonce(
    PLAY_PAGE
      .replace('__PLAYER_SOURCES__', serializePlayerSources(playerSourceOptions(args.src, args.id, args.ep, bgmId, session.uid)))
      .replace('__MONITOR_CONFIG__', inlineJson(monitor))
      .replace('__PAGE_ARGS__', inlineJson({ src: args.src, id: args.id, ep: args.ep, bgmId, ownerId: session.uid, epOffset: playerEpOffset(args.src, args.id, bgmId, session.uid) })),
  )
  playerPageSecurity(c, page.nonce, { inlineStyles: true })
  c.header('Referrer-Policy', 'no-referrer')
  return c.html(page.html)
})

export default player
