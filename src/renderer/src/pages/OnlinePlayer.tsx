// 在线观看播放页(/play?bgm=<bgmId>)。沉浸式,无侧边栏。
//
// 源切换与绑定的关系(别回退成「切换器 = bindings」):
//   - 稀饭/Girigiri/嗷呜三个 chips **常驻**,与有没有绑定无关;自定义链接追加在后。
//   - 未绑定的站是虚线 chip,点开才**懒式搜索这一个站**(绝不并发搜三站——那两站有
//     验证码);挑中候选自动写回 binding,下次直接播。
//   - 跨站不做自动推断:每个站的关联都是用户第一次点它时亲手挑的。
//
// 播放形态按源分四种:
//   - Xifan / Aowu:解析出媒体直链,包成 mtmedia:// 走主进程流代理再喂 <video>
//     (直链直接喂会被 origin 拦,见 main/shared/media-proxy.ts)。
//   - Girigiri:按后缀分流 —— 多数线路是 m3u8,由 hls.js 走 MSE;**少数老番线路给的是
//     .mp4 直链**,走和稀饭一样的路径。别假设 girigiri 一定是 HLS。
//   - B 站普通视频(BV):**自研播放** —— 主进程要 DASH 分轨、拼 MPD 交给 shaka。
//     **别退回官方外链播放器**(player.bilibili.com):它把画质锁在 360P、暂停弹推荐位、
//     盖引流层、合集拿不到分 P 列表,四条都是写死的,登录也解不开。
//   - 番剧 ep 链接 / 其他自定义源:<webview> 嵌站点自己的播放器(番剧走另一套 pgc
//     playurl,暂未自研)。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import Hls from 'hls.js'
import shaka from 'shaka-player'
import BiliLoginModal from '../components/BiliLoginModal'
import BiliSmsLoginModal from '../components/BiliSmsLoginModal'
import ErrorPanel from '../components/ErrorPanel'
import type { AnimeBinding } from '../stores/animeTrackStore'
import { playbackEpisodeOffset } from '../../../../web/shared/playback-binding'
import type { MediaFailure, XifanPlaybackCooldown } from '../../../shared/playback-status'
import { friendlyError, XifanMediaError } from '../utils/errorMessage'
import { animeTrackStore, useAnimeTrack } from '../stores/animeTrackStore'
import { useSourceSearch } from '../hooks/useSourceSearch'
import { usePlayerKeys } from '../hooks/usePlayerKeys'
import { biliMpdUri, pickVideoTracks } from '../utils/biliMpd'
import { isLegacyBilibiliBinding } from '../utils/bilibiliBinding'
import type { SearchCard, Source } from '../types/search'
import type { BiliDash, BiliVideoInfo } from '../types/bili'
import type { XifanWatchInfo } from '../types/xifan'
import type { AowuWatchInfo } from '../types/aowu'
import type { GirigiriWatchInfo } from '../types/girigiri'
import PlayerControls from '../components/PlayerControls'
import { GoodEpisodesEditor, NoteTip } from '../components/GoodEpisodesEditor'

// shaka 只认注册过的 scheme,不注册会直接报 UNSUPPORTED_SCHEME。用它自带的 fetch 插件。
shaka.polyfill.installAll()
shaka.net.NetworkingEngine.registerScheme(
  'mtmedia',
  shaka.net.HttpFetchPlugin.parse,
  shaka.net.NetworkingEngine.PluginPriority.PREFERRED,
  true, // progressSupport
)

// Bilibili 排第一:default-pick 依这个顺序找「第一个已绑定的内置源」,保留了
// 「手动挑的 B 站源比搜出来的可信」这个原有优先级,不用再单独判一次。
const BUILTINS: Source[] = ['Bilibili', 'Xifan', 'Girigiri', 'Aowu']

interface PlayEp {
  idx: number
  label: string
}

interface PlayLine {
  name: string
  eps: PlayEp[]
}

/** 站点数据:线路 + 各线路集列表,连同解析播放地址所需的原始 watch 信息。 */
type SiteData =
  | { kind: 'xifan'; info: XifanWatchInfo; lines: PlayLine[]; offset: number }
  | { kind: 'aowu'; info: AowuWatchInfo; lines: PlayLine[] }
  | { kind: 'girigiri'; info: GirigiriWatchInfo; lines: PlayLine[]; offset: number }
  | { kind: 'bili'; info: BiliVideoInfo; lines: PlayLine[] }

type PlayerView =
  | { mode: 'none' }
  | { mode: 'loading' }
  | { mode: 'search' }
  | { mode: 'video'; url: string; isHls: boolean; reopen?: number; xifanAttempt?: string }
  | { mode: 'dash'; dash: BiliDash }
  | { mode: 'embed'; url: string; isBili: boolean }
  | { mode: 'error'; err: unknown; cooldown?: XifanPlaybackCooldown }

type ConnectivityState = 'online' | 'checking' | 'offline' | 'recovering'

interface ResumePoint {
  key: string
  time: number
  shouldPlay: boolean
}

/** 源切换器的一项:三个内置源常驻(binding 可空),自定义 binding 追加。 */
interface SourceEntry {
  key: string
  label: string
  builtin?: Source
  binding?: AnimeBinding
}

function bindingUrl(b: AnimeBinding): string {
  return b.sourceUrl || b.sourceKey
}

/** B 站普通视频链接里的 BV 号;番剧(/bangumi/play/ep…)没有 BV,返回 null。 */
function biliBvid(raw: string): string | null {
  if (!/bilibili\.com/i.test(raw)) return null
  return /BV[0-9A-Za-z]{10}/.exec(raw)?.[0] ?? null
}

/** B 站番剧链接 → 官方外链播放器 URL(番剧暂未自研,画质锁死等毛病一并继承)。 */
function biliBangumiEmbedUrl(raw: string): string | null {
  const ep = /bilibili\.com\/bangumi\/play\/ep(\d+)/.exec(raw)
  return ep ? `https://player.bilibili.com/player.html?ep_id=${ep[1]}&autoplay=0` : null
}

// 源站的 Range 和防盗链处理由主进程媒体代理负责。
function toMediaProxy(url: string, xifanAttempt?: string): string {
  if (!/^https?:\/\//i.test(url)) return url
  return `mtmedia://media/?u=${encodeURIComponent(url)}${xifanAttempt ? `&xifan=${xifanAttempt}` : ''}`
}

function isHlsMedia(url: string): boolean {
  return /\.m3u8(?:[?#]|$)/i.test(url)
}

function isHttpResponseError(error: unknown): boolean {
  return error instanceof Error && /\b(?:HTTP [45]\d{2}|rate_limited)\b/.test(error.message)
}

function mediaHttpError(status: number, retryAfter: string | null): Error {
  const wait = retryAfter && /^\d+$/.test(retryAfter) ? ` · Retry-After ${retryAfter}s` : ''
  return new Error(`媒体请求失败（HTTP ${status}${wait}）`)
}

/**
 * 摘掉一个 <video> 时把它收干净。React 只是把元素从 DOM 上拿下来,不保证媒体停下。
 *
 * 先静音再 pause / 清 src / load():muted 同步生效,底层拆解多慢声音都立刻断。
 *
 * 注意:曾经长期被当成「暂停/退出后仍有声音」的元凶,**并不是**。那个 bug 的根因是稀饭
 * 安全检查的隐藏 BrowserWindow 在后台播站点自己的播放器(见 xifan/browser-challenge.ts),
 * 与这里无关。这个函数负责的只是换集/换线路/离开播放页时把自家 <video> 收干净。
 */
function detachVideo(el: HTMLVideoElement): void {
  try {
    el.muted = true
    el.volume = 0
    el.pause()
    el.removeAttribute('src')
    el.srcObject = null
    el.load()
  } catch { /* 元素已被销毁,忽略 */ }
}

/** 集数格子的短显示:「第01集/话」类标签抽出数字,OVA/BD 等特殊标签原样展示。 */
function epShort(e: PlayEp): string {
  const m = /^第\s*0*(\d+)\s*[话集]$/.exec(e.label)
  if (m) return m[1].padStart(2, '0')
  return e.label || String(e.idx).padStart(2, '0')
}

function trackEpisodes(episodes: PlayEp[], offset: number, limit: number): PlayEp[] {
  return episodes.flatMap(episode => {
    const idx = episode.idx - offset
    if (idx < 1 || idx > limit) return []
    const numbered = /^\s*(?:第|EP)?\s*\d+\s*[集话話]?\s*$/i.test(episode.label)
    return [{ idx, label: offset && numbered ? `第${idx}集` : episode.label }]
  })
}

async function loadSiteData(binding: AnimeBinding, preferCache: boolean, total?: number): Promise<SiteData> {
  const url = bindingUrl(binding)
  const bvid = biliBvid(url)
  if (bvid) {
    // 合集/多 P 稿件的 pages 就是集数列表(page = 链接上的 &p=N)。单 P 稿件 pages
    // 长度为 1,网格只有一格,与其他源形态一致。B 站只有一条「线路」。
    const info = await window.biliApi.videoInfo(bvid)
    if (info.pages.length === 0) throw new Error('这个稿件没有可播放的分 P')
    const lines = [{ name: 'B 站', eps: info.pages.map((p) => ({ idx: p.page, label: p.part })) }]
    return { kind: 'bili', info, lines }
  }
  const bindingOffset = playbackEpisodeOffset(binding.epOffset)
  const offset = bindingOffset ?? 0
  const limit = bindingOffset !== null && total && total > 0 ? total : Infinity
  if (binding.source === 'Xifan') {
    // 主进程按新站选集元数据解析，旧站绑定会提示重新确认。
    const info = await window.xifanApi.getWatch(url, preferCache)
    if (info.error) throw new Error(info.error)
    const playable = info.sources.map(source => ({
      source, line: { name: source.name, eps: trackEpisodes(source.episodeNumbers.map(idx => ({ idx, label: source.epLabels[idx - 1] })), offset, limit) },
    })).filter(item => item.line.eps.length > 0)
    if (!playable.length) throw new Error('稀饭暂无可播放集数')
    return { kind: 'xifan', info: { ...info, sources: playable.map(item => item.source) }, lines: playable.map(item => item.line), offset }
  }
  if (binding.source === 'Girigiri') {
    const info = await window.girigiriApi.getWatch(url)
    if (info.error) throw new Error(info.error)
    const playable = info.sources.map(source => ({
      source, line: { name: source.name, eps: trackEpisodes(source.episodes.map(e => ({ idx: e.idx, label: e.name })), offset, limit) },
    })).filter(item => item.line.eps.length > 0)
    if (!playable.length) throw new Error('没有解析到可播放的线路,换个源试试')
    return { kind: 'girigiri', info: { ...info, sources: playable.map(item => item.source) }, lines: playable.map(item => item.line), offset }
  }
  const info = await window.aowuApi.getWatch(url)
  if (info.error) throw new Error(info.error)
  const lines = info.sources.map((s) => ({
    name: s.name,
    eps: s.episodes.map((e) => ({ idx: e.idx, label: e.label })),
  }))
  return { kind: 'aowu', info, lines }
}

/** 一集解析出来的播放形态:B 站是 DASH 分轨,其余是一条 url(mp4 或 m3u8)。 */
type Stream =
  | { kind: 'url'; url: string; isHls: boolean }
  | { kind: 'dash'; dash: BiliDash }

/** 解析某条线路某一集的播放地址:B 站给 DASH,girigiri 给 m3u8(HLS),其余给 mp4 直链。 */
async function resolveStream(data: SiteData, lineIdx: number, ep: number, refreshXifan = false): Promise<Stream> {
  if (data.kind === 'bili') {
    const page = data.info.pages.find((p) => p.page === ep)
    if (!page) throw new Error('这个稿件没有这一集')
    return { kind: 'dash', dash: await window.biliApi.dash(data.info.aid, page.cid) }
  }
  if (data.kind === 'girigiri') {
    const line = data.info.sources[lineIdx]
    if (!line) throw new Error('线路不存在,换一条线路试试')
    const sourceEpisode = ep + data.offset
    const epInfo = line.episodes.find((e) => e.idx === sourceEpisode)
    if (!epInfo) throw new Error('这条线路没有这一集,换一条线路试试')
    const url = await window.girigiriApi.resolveEpUrl(epInfo.url, false, sourceEpisode)
    if (!url) throw new Error('未能取到这一集的播放地址')
    // girigiri **不都是 HLS**:部分老番线路给的是 .mp4 直链,按后缀决定播放方式
    return { kind: 'url', url, isHls: isHlsMedia(url) }
  }
  if (data.kind === 'aowu') {
    const line = data.info.sources[lineIdx]
    if (!line) throw new Error('线路不存在,换一条线路试试')
    const url = await window.aowuApi.resolveMp4Url(data.info.id, line.idx, ep)
    return { kind: 'url', url, isHls: false }
  }
  const line = data.info.sources[lineIdx]
  if (!line) throw new Error('线路不存在,换一条线路试试')
  if (!line.epPage) throw new Error('这条线路没有可用的播放地址,换一条线路试试')
  // 新版地址按剧集 ID 签发，旧版按文件名推算的模板不再用于播放。
  const real = await window.xifanApi.resolvePlayUrl(line.template, line.epPage, ep + data.offset, refreshXifan)
  if (!real) throw new Error('未能解析到这一集的播放地址')
  return { kind: 'url', url: real, isHls: isHlsMedia(real) }
}

/** 把选中的 qn 落到 shaka 上。B 站同档画质有多种编码,MPD 里只放了 avc1,按高度匹配。 */
function applyQuality(player: shaka.Player, dash: BiliDash, qn: number): void {
  const want = pickVideoTracks(dash).find((v) => v.id === qn)
  const tracks = player.getVariantTracks()
  const track = (want && tracks.find((t) => t.height === want.height)) ?? tracks[0]
  if (track) player.selectVariantTrack(track, true)
}

export default function OnlinePlayer(): JSX.Element {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const bgmId = Number(params.get('bgm') ?? 0)
  const track = useAnimeTrack(bgmId)
  const [goodEpsOpen, setGoodEpsOpen] = useState(false)
  const [onlyGoodEps, setOnlyGoodEps] = useState(false)
  // 鉴赏神回备注 hover 提示：同 GoodEpisodesEditor 的 NoteTip,~120ms 防抖后即显,比原生 title 快。
  const [noteHoverTip, setNoteHoverTip] = useState<{ text: string; anchor: DOMRect } | null>(null)
  const noteTipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showNoteTip = useCallback((text: string, anchor: DOMRect) => {
    if (noteTipTimer.current) clearTimeout(noteTipTimer.current)
    noteTipTimer.current = setTimeout(() => setNoteHoverTip({ text, anchor }), 120)
  }, [])
  const hideNoteTip = useCallback(() => {
    if (noteTipTimer.current) clearTimeout(noteTipTimer.current)
    setNoteHoverTip(null)
  }, [])
  useEffect(() => () => { if (noteTipTimer.current) clearTimeout(noteTipTimer.current) }, [])

  // ── 源切换器条目:三个内置源常驻 + 自定义 binding 追加 ──────────────────────
  const entries = useMemo<SourceEntry[]>(() => {
    const bindings = track?.bindings ?? []
    // Bilibili 源重构前,手动加的链接没有专属 source,存成 Custom + bilibili.com 链接
    // (isLegacyBilibiliBinding)。让它顶进 Bilibili 内置槽位,而不是掉进下面的自定义
    // 条目里——否则默认选中逻辑找不到"已绑的 Bilibili"，会回落去选空的 B 站搜索位。
    const builtinEntries = BUILTINS.map((s) => ({
      key: `b:${s}`,
      label: s === 'Xifan' ? '稀饭' : s === 'Aowu' ? '嗷呜' : s === 'Bilibili' ? 'B 站' : s,
      builtin: s,
      binding: bindings.find((b) => b.source === s) ??
        (s === 'Bilibili' ? bindings.find(isLegacyBilibiliBinding) : undefined),
    }))
    const customEntries = bindings
      .filter((b) => b.source === 'Custom' && !isLegacyBilibiliBinding(b))
      .map((b, i) => ({
        key: `c:${i}:${b.sourceKey}`,
        label: b.sourceTitle || '自定义',
        binding: b,
      }))
    return [...builtinEntries, ...customEntries]
  }, [track])

  // 默认选中优先级:第一个已绑定的内置源(BUILTINS 顺序把 Bilibili 排最前,保留
  // 「用户手动挑的源比搜出来的可信」这个原有意图)→ 第一个内置源(未绑,进懒搜索)→
  // 第一个自定义条目。只在初次进入时定一次。
  const [selKey, setSelKey] = useState<string | null>(null)
  useEffect(() => {
    if (selKey !== null || entries.length === 0) return
    const pick =
      entries.find((e) => e.builtin && e.binding) ??
      entries.find((e) => e.builtin) ??
      entries[0]
    setSelKey(pick.key)
  }, [entries, selKey])
  // 回落顺序必须与上面 effect 的挑选优先级**一致**:effect 要等一帧才把 selKey 落下,
  // 而这一帧里 `entry` 若回落到 entries[0](未绑定的 B 站)就会把 view 置成 search;
  // 下一帧 entry 已经变成真正选中的源,view 却还停在 search —— 于是用**那个源**挂出搜索面板,
  // 面板一挂载自动搜,白打一发站点搜索(还会撞出验证码)。让第一帧就选对源,这个窗口就不存在。
  const entry =
    entries.find((e) => e.key === selKey) ??
    entries.find((e) => e.builtin && e.binding) ??
    entries.find((e) => e.builtin) ??
    entries[0]

  const [data, setData] = useState<SiteData | null>(null)
  const startsPaused = data?.kind === 'xifan' || data?.kind === 'girigiri'
  const [lineIdx, setLineIdx] = useState(0)
  const [ep, setEp] = useState<number | null>(null)
  const [view, setView] = useState<PlayerView>({ mode: 'none' })
  const videoKey = view.mode === 'video' ? `${view.url}:${view.reopen ?? 0}` : 'dash'
  const [reloadTick, setReloadTick] = useState(0)
  const [resolveTick, setResolveTick] = useState(0)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const hlsRef = useRef<Hls | null>(null)
  const playerRef = useRef<shaka.Player | null>(null)
  // 竞态防护:切站/切集后,旧的异步结果作废
  const seqRef = useRef(0)
  // 当前集的未知媒体错误最多尝试一次重新解析，避免 onError 循环。
  const fallbackTriedRef = useRef(false)
  // 已试过的线路。换站/换番才清零,**换集保留** —— 一条线路整体不行就跨集一直绕开它。
  // 手动切走的线路也计入;Try again 清零重来一轮。
  const triedLinesRef = useRef<Set<number>>(new Set())
  const [connectivity, setConnectivity] = useState<ConnectivityState>(navigator.onLine ? 'online' : 'offline')
  const networkInterruptedRef = useRef(false)
  const connectivityCheckRef = useRef<Promise<boolean> | null>(null)
  const handlingFailureRef = useRef<number | null>(null)
  const resumePointRef = useRef<ResumePoint | null>(null)
  const playbackKeyRef = useRef('')
  const refreshXifanKeyRef = useRef('')
  const mountedVideoKeyRef = useRef('')
  const startupEventsRef = useRef({ ready: false, playing: false })
  const networkRecoveryGraceUntilRef = useRef(0)
  const outageGenerationRef = useRef(0)
  const recoveredOutageRef = useRef(-1)
  const terminalMediaErrorRef = useRef(false)
  const failedXifanAttemptRef = useRef<string>()
  const entrySourceKey = entry?.binding && `${bindingUrl(entry.binding)}:${entry.binding.epOffset ?? ''}`
  const playbackSourceKey = `${bgmId}:${entry?.key ?? 'none'}:${entrySourceKey ?? 'none'}`
  playbackKeyRef.current = `${playbackSourceKey}:${lineIdx}:${ep ?? 'none'}`
  const xifanLineName = data?.kind === 'xifan' ? data.lines[lineIdx]?.name : undefined
  const isXifanSelected = entry?.binding?.source === 'Xifan'
  const logXifanPlayback = useCallback((message: string, error?: unknown, level?: 'info' | 'warn') => {
    if (!isXifanSelected) return
    const line = xifanLineName && ep !== null ? ` · 第 ${ep} 集 · ${xifanLineName}` : ''
    const reason = error === undefined ? '' : ` · ${error instanceof Error ? error.message : String(error)}`
    window.systemApi.logPlayback(`稀饭 · BGM ${bgmId}${line} · ${message}${reason}`, level)
  }, [bgmId, ep, isXifanSelected, xifanLineName])

  const showPlaybackError = async (error: unknown, xifan: boolean): Promise<void> => {
    const seq = seqRef.current
    const limited = xifan && error instanceof Error && /\b(?:HTTP 429|rate_limited)\b/.test(error.message)
    const cooldown = limited ? await window.xifanApi.playbackCooldown().catch((reason: unknown) => {
      logXifanPlayback('读取限流等待时间失败', reason)
      return null
    }) : null
    if (seqRef.current === seq) setView({ mode: 'error', err: error, cooldown: cooldown ?? undefined })
  }

  // B 站登录态(null = 还没查);webviewKey 用于登录后强制重载 webview
  const [biliLoggedIn, setBiliLoggedIn] = useState<boolean | null>(null)
  const [biliQrOpen, setBiliQrOpen] = useState(false)
  const [biliSmsOpen, setBiliSmsOpen] = useState(false)
  const [webviewKey, setWebviewKey] = useState(0)
  // 站点播放器请求全屏时,把 webview 容器铺满整扇窗 —— 否则它只在「标题下方那个箱子」里
  // 全屏,顶部 app chrome 还露着。只切容器 class,webview 元素不换位置不重载、不打断播放;
  // Esc / 站点退出全屏会派发 leave 事件收起,不用自己接键盘。
  const [embedFs, setEmbedFs] = useState(false)
  const [embedWebviewEl, setEmbedWebviewEl] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const el = embedWebviewEl
    if (!el) return
    setEmbedFs(false) // 新挂载的 webview 一定不在全屏态,避免切源后残留铺满
    const onEnter = (): void => setEmbedFs(true)
    const onLeave = (): void => setEmbedFs(false)
    el.addEventListener('enter-html-full-screen', onEnter)
    el.addEventListener('leave-html-full-screen', onLeave)
    return () => {
      el.removeEventListener('enter-html-full-screen', onEnter)
      el.removeEventListener('leave-html-full-screen', onLeave)
    }
  }, [embedWebviewEl])
  // 离开 embed(切到内置源)时兜底收起,免得残留的全屏态盖住别的源
  useEffect(() => { if (view.mode !== 'embed') setEmbedFs(false) }, [view.mode])
  // 选中的画质(B 站 DASH)。null = 还没选,加载完取该稿件最高的一档。
  // 换集**保留**用户选的档:切到没有该档的稿件时,load 完自动回落到最高档。
  const [qn, setQn] = useState<number | null>(null)

  // 挑中候选自动关联后的轻提示
  const [toastText, setToastText] = useState<string | null>(null)
  useEffect(() => {
    if (!toastText) return
    const t = setTimeout(() => setToastText(null), 3600)
    return () => clearTimeout(t)
  }, [toastText])

  const stopActivePlayback = useCallback(() => {
    const hls = hlsRef.current
    hlsRef.current = null
    if (hls) hls.destroy()
    const player = playerRef.current
    playerRef.current = null
    if (player) void player.destroy()
    if (videoRef.current) detachVideo(videoRef.current)
    window.systemApi.releaseMedia()
  }, [])

  const rememberPlaybackPoint = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    const key = mountedVideoKeyRef.current || playbackKeyRef.current
    const previous = resumePointRef.current?.key === key ? resumePointRef.current : null
    resumePointRef.current = {
      key,
      time: Number.isFinite(video.currentTime) ? video.currentTime : previous?.time ?? 0,
      // error 事件到来时 paused 可能已经变 true；保留断流前记下的“本来在播放”。
      shouldPlay: previous?.shouldPlay === true || !video.paused,
    }
  }, [])

  const markNetworkInterrupted = useCallback(() => {
    rememberPlaybackPoint()
    if (!networkInterruptedRef.current) outageGenerationRef.current++
    networkInterruptedRef.current = true
    setConnectivity('offline')
  }, [rememberPlaybackPoint])

  const checkConnectivity = useCallback(async (): Promise<boolean> => {
    if (!navigator.onLine) return false
    if (connectivityCheckRef.current) return connectivityCheckRef.current
    const job = window.systemApi.checkConnectivity().catch(() => false)
    connectivityCheckRef.current = job
    try {
      return await job
    } finally {
      if (connectivityCheckRef.current === job) connectivityCheckRef.current = null
    }
  }, [])

  const resumeCurrentLine = useCallback(() => {
    if (!networkInterruptedRef.current) return
    const generation = outageGenerationRef.current
    if (recoveredOutageRef.current === generation) return
    recoveredOutageRef.current = generation
    networkInterruptedRef.current = false
    if (isXifanSelected && view.mode === 'error') {
      setConnectivity('online')
      return
    }
    setConnectivity('recovering')
    stopActivePlayback()
    if (data?.kind === 'xifan' && view.mode === 'video') {
      logXifanPlayback('网络恢复，使用已取得的地址恢复当前线路')
      setView({ ...view, reopen: ++seqRef.current, xifanAttempt: crypto.randomUUID() })
    } else if (data) setResolveTick((tick) => tick + 1)
    else setReloadTick((tick) => tick + 1)
  }, [data, isXifanSelected, logXifanPlayback, stopActivePlayback, view])

  /** 网络恢复只重开当前源 / 当前线路一次，不刷新其它线路，也不周期探测。 */
  useEffect(() => {
    let timer: number | null = null
    const onOffline = (): void => {
      if (timer !== null) window.clearTimeout(timer)
      timer = null
      markNetworkInterrupted()
    }
    const onOnline = (): void => {
      networkRecoveryGraceUntilRef.current = Date.now() + 5000
      const video = videoRef.current
      const point = resumePointRef.current
      const stillHealthy = !terminalMediaErrorRef.current && !!video && !video.error && video.readyState >= 2
        && (point?.shouldPlay !== true || video.readyState >= 3)
      if (stillHealthy) {
        networkInterruptedRef.current = false
        resumePointRef.current = null
        setConnectivity('online')
        return
      }
      if (playerRef.current) {
        recoveredOutageRef.current = outageGenerationRef.current
        networkInterruptedRef.current = false
        setConnectivity('recovering')
        return // Shaka 自己监听 online 并 retryStreaming；这里不能再重建第二份 DASH 请求。
      }
      if (!networkInterruptedRef.current) return
      setConnectivity('recovering')
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        if (!navigator.onLine) {
          setConnectivity('offline')
          return
        }
        void checkConnectivity().then((online) => {
          if (online) resumeCurrentLine()
          else setConnectivity('offline')
        })
      }, 600)
    }
    window.addEventListener('offline', onOffline)
    window.addEventListener('online', onOnline)
    if (!navigator.onLine) onOffline()
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('online', onOnline)
    }
  }, [checkConnectivity, markNetworkInterrupted, resumeCurrentLine])

  const retryConnectivity = useCallback(async () => {
    setConnectivity('checking')
    if (await checkConnectivity()) resumeCurrentLine()
    else setConnectivity('offline')
  }, [checkConnectivity, resumeCurrentLine])

  // ── 切换源(或绑定落地 / 手动重试)时决定播放器形态 ───────────────────────────
  const entryKey = entry?.key
  useEffect(() => {
    // 每条分支之前先让旧异步结果失效并收掉旧媒体请求；自定义 / 未绑定分支也不能漏。
    const seq = ++seqRef.current
    stopActivePlayback()
    setData(null)
    setLineIdx(0)
    setEp(null)
    if (!entry) return
    if (!entry.builtin && !biliBvid(bindingUrl(entry.binding!))) {
      // 自定义源(番剧 ep / 非 B 站站点):webview 嵌站点自己的播放器。
      // B 站**普通视频**不走这里 —— 它有 BV 号,下面按内置源一样解析 DASH 自研播放。
      const raw = bindingUrl(entry.binding!)
      const embed = biliBangumiEmbedUrl(raw)
      setView({ mode: 'embed', url: embed ?? raw, isBili: /bilibili\.com/i.test(raw) })
      setConnectivity(navigator.onLine ? 'online' : 'offline')
      return
    }
    if (entry.builtin && !entry.binding) {
      // 未绑定的内置源:懒式单站搜索(面板挂在播放器区,挑中自动关联)
      setView({ mode: 'search' })
      setConnectivity(navigator.onLine ? 'online' : 'offline')
      return
    }
    setView({ mode: 'loading' })
    if (!navigator.onLine) {
      markNetworkInterrupted()
      return
    }
    const preferCache = typeof track?.totalEpisodes === 'number' && track.totalEpisodes > 0
    // 开发模式会立即重跑挂载 effect，作废的挂载不发起详情请求。
    queueMicrotask(() => {
      if (seqRef.current !== seq) return
      logXifanPlayback('读取新版选集与线路')
      void loadSiteData(entry.binding!, preferCache, track?.totalEpisodes)
        .then((d) => {
          if (seqRef.current !== seq) return
          if (d.kind === 'xifan') {
            const lines = d.lines.map((line) => `${line.name} ${line.eps.length} 集`).join('、')
            logXifanPlayback(`选集已就绪 · ${lines}`)
          }
          setData(d)
          setView({ mode: 'none' })
          setConnectivity('online')
        })
        .catch(async (err) => {
          if (seqRef.current !== seq) return
          logXifanPlayback('读取选集失败', err)
          const online = isHttpResponseError(err) || await checkConnectivity()
          if (seqRef.current !== seq) return
          if (!online) {
            markNetworkInterrupted()
            return
          }
          setConnectivity('online')
          await showPlaybackError(err, entry.binding?.source === 'Xifan')
        })
    })
    return () => { if (seqRef.current === seq) seqRef.current++ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entryKey, entrySourceKey, reloadTick])

  // 离开播放页时通知主进程收掉在线播放的缓冲(mp4 后台顺序流 + HLS 分片预取)——
  // 不收的话关掉播放器后台还在把整集下满,白占带宽和磁盘/内存。换集换源不用管:
  // 目标地址一变,主进程那边旧 session 自己就被顶掉了。
  // 顺序要紧:先停掉 <video>(ref 回调里的 detachVideo 已在 commit 阶段做过一遍,
  // 这里是兜底),再通知主进程 release —— 反过来的话,还在播的元素会立刻发新的
  // mtmedia 请求,把刚删掉的临时文件重新建出来。
  // 收**所有**登记过的元素,不只是 videoRef 当前指着的那个:ref 只记得住最后一个,
  // 之前没收干净的会留在 tracked 里,而声音恰恰可能来自那些。
  useEffect(() => () => stopActivePlayback(), [stopActivePlayback])

  // ── B 站登录态:选中的是 B 站源时查一次 ────────────────────────────────────
  // 画质由登录态决定(匿名最高 480P,登录后才有 1080P),所以自研播放的 B 站源也要查。
  // 用 biliBvid() 而不是「builtin === Bilibili」:老数据里手动贴的 bilibili.com
  // Custom 链接也要走这条(同样自研播放,同样需要登录态查画质)。
  const needBiliAuth = !!entry?.binding && biliBvid(bindingUrl(entry.binding)) !== null
  useEffect(() => {
    if (!needBiliAuth) return
    let alive = true
    void window.biliApi.status().then((s) => { if (alive) setBiliLoggedIn(s.loggedIn) })
    return () => { alive = false }
  }, [needBiliAuth])

  // 登录态一变,画质档位跟着变 —— 重新解析这一集(自研播放),webview 那条则整个重载。
  const handleBiliAuthChanged = (loggedIn: boolean): void => {
    setBiliLoggedIn(loggedIn)
    setQn(null)
    setResolveTick((t) => t + 1)
    setWebviewKey((k) => k + 1)
  }
  const handleBiliLogout = (): void => {
    void window.biliApi.logout().then((s) => handleBiliAuthChanged(s.loggedIn))
  }

  // 默认选「追番卡片上显示的那一集」——所见即所播,**不是**「下一集」(用户定调)。
  // episode=0 → 第一集;超出这条线路的集数(如 BD 线只有特典)→ 最后一集。
  useEffect(() => {
    if (!data || ep !== null) return
    const eps = data.lines[lineIdx]?.eps ?? []
    if (eps.length === 0) return
    const wanted = track?.episode ?? 0
    const last = eps[eps.length - 1]
    const target =
      eps.find((e) => e.idx === wanted) ??
      (wanted > last.idx ? last : eps[0])
    setEp(target.idx)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, lineIdx, ep])

  // ── 选集 / 换线路(或重试)时解析播放地址 ────────────────────────────────────
  useEffect(() => {
    if (!data || ep === null) return
    const seq = ++seqRef.current
    stopActivePlayback()
    fallbackTriedRef.current = false
    if (data.kind === 'xifan' && !data.lines[lineIdx]?.eps.some((episode) => episode.idx === ep)) {
      const err = new Error(`稀饭这条线路尚未提供第 ${ep} 集`)
      logXifanPlayback(err.message)
      setView({ mode: 'error', err })
      return
    }
    setView({ mode: 'loading' })
    if (!navigator.onLine) {
      markNetworkInterrupted()
      return
    }
    logXifanPlayback('准备播放地址')
    const refreshXifan = data.kind === 'xifan' && refreshXifanKeyRef.current === playbackKeyRef.current
    refreshXifanKeyRef.current = ''
    resolveStream(data, lineIdx, ep, refreshXifan)
      .then((s) => {
        if (seqRef.current !== seq) return
        terminalMediaErrorRef.current = false
        if (data.kind === 'xifan' && s.kind === 'url') {
          logXifanPlayback(`已取得播放地址 · ${s.isHls ? 'HLS' : 'MP4'} · ${new URL(s.url).host} · 预载媒体`)
        }
        setView(s.kind === 'dash' ? { mode: 'dash', dash: s.dash } : {
          mode: 'video', url: s.url, isHls: s.isHls, reopen: seq,
          // Chromium 可能记住旧代理地址的媒体错误，同一签名地址也要以新播放尝试重新打开。
          xifanAttempt: data.kind === 'xifan' ? crypto.randomUUID() : undefined,
        })
      })
      .catch(async (err) => {
        if (seqRef.current !== seq) return
        logXifanPlayback('获取播放地址失败', err)
        const online = isHttpResponseError(err) || await checkConnectivity()
        if (seqRef.current !== seq) return
        if (!online) {
          markNetworkInterrupted()
          return
        }
        setConnectivity('online')
        await showPlaybackError(err, data.kind === 'xifan')
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, lineIdx, ep, resolveTick])

  // 「已试线路」记录只在换站/换番(data 重新加载成新对象)时清零 —— 换集**不**清,
  // 同一部番里一条线路整体不行就跨集一直绕开它。triedLines 存的是当前 data 的
  // 线路下标,换站后下标语义全变、必须清;换集 data 引用不变,不触发本 effect,
  // 保留累积。手动选线路 / 自动兜底 / Try again 各自维护(见 selectLine /
  // tryNextLine / retry)。
  useEffect(() => {
    triedLinesRef.current = new Set()
  }, [data])

  /** 只有确认全局网络可用后，才允许把一次媒体错误归因到当前线路。 */
  const handleNetworkSensitiveFailure = (onConnectedFailure: () => void, reason?: string): void => {
    const failureSeq = seqRef.current
    if (handlingFailureRef.current === failureSeq) return
    rememberPlaybackPoint()
    if (navigator.onLine && Date.now() < networkRecoveryGraceUntilRef.current) {
      if (recoveredOutageRef.current !== outageGenerationRef.current) {
        networkInterruptedRef.current = true
        setConnectivity('offline')
        resumeCurrentLine()
      } else {
        setConnectivity('online')
        onConnectedFailure()
      }
      return
    }
    if (!navigator.onLine) {
      logXifanPlayback('设备离线，保留当前线路和进度', reason)
      markNetworkInterrupted()
      return
    }
    handlingFailureRef.current = failureSeq
    const outageGeneration = outageGenerationRef.current
    setConnectivity('checking')
    void checkConnectivity()
      .then((online) => {
        if (seqRef.current !== failureSeq) return
        if (outageGenerationRef.current !== outageGeneration) return
        if (!online) {
          logXifanPlayback('全局连通性检查未通过，保留当前线路和进度', reason)
          markNetworkInterrupted()
          return
        }
        setConnectivity('online')
        onConnectedFailure()
      })
      .finally(() => {
        if (handlingFailureRef.current === failureSeq) handlingFailureRef.current = null
      })
  }

  // 播放失败自动兜底:换下一条**还没试过**、且含本集的线路(只换线路不跳集);
  // 三条都试完才停下报错。
  const tryNextLine = (): void => {
    if (!data || ep === null) return
    triedLinesRef.current.add(lineIdx)
    const nextIdx = data.lines.findIndex(
      (ln, i) => !triedLinesRef.current.has(i) && ln.eps.some((e) => e.idx === ep),
    )
    if (nextIdx >= 0) {
      const from = data.lines[lineIdx]?.name || `线路 ${lineIdx + 1}`
      const to = data.lines[nextIdx]?.name || `线路 ${nextIdx + 1}`
      setToastText(`${from} 播放失败,已自动切到 ${to}`)
      setLineIdx(nextIdx) // 触发解析 effect 换线路重播(triedLines 不清,防死循环)
    } else {
      setView({ mode: 'error', err: new Error('所有线路都播放失败了,可切换上方网站或稍后重试') })
    }
  }

  const handleResolveFallbackError = (seq: number, err: unknown): void => {
    if (seqRef.current !== seq) return
    if (isHttpResponseError(err)) setView({ mode: 'error', err })
    else handleNetworkSensitiveFailure(tryNextLine)
  }

  // 未知播放错误经连通性检查后，可以先在本线路重新解析一次，再考虑其他线路。
  const handleConfirmedVideoError = (): void => {
    if (view.mode !== 'video' || !data || data.kind === 'xifan' || ep === null) return
    stopActivePlayback()
    if (data.kind === 'girigiri' && !fallbackTriedRef.current) {
      const line = data.info.sources[lineIdx]
      const sourceEpisode = ep + data.offset
      const epInfo = line?.episodes.find((e) => e.idx === sourceEpisode)
      if (epInfo) {
        fallbackTriedRef.current = true
        const seq = ++seqRef.current
        setView({ mode: 'loading' })
        window.girigiriApi.resolveEpUrl(epInfo.url, true, sourceEpisode)
          .then((real) => {
            if (seqRef.current !== seq) return
            if (real) {
              terminalMediaErrorRef.current = false
              setView({ mode: 'video', url: real, isHls: isHlsMedia(real) })
            }
            else tryNextLine()
          })
          .catch((err) => handleResolveFallbackError(seq, err))
        return
      }
    }
    if (data.kind === 'aowu' && !fallbackTriedRef.current) {
      const line = data.info.sources[lineIdx]
      if (line) {
        fallbackTriedRef.current = true
        const seq = ++seqRef.current
        setView({ mode: 'loading' })
        window.aowuApi.resolveMp4Url(data.info.id, line.idx, ep, true)
          .then((real) => {
            if (seqRef.current !== seq) return
            if (real) {
              terminalMediaErrorRef.current = false
              setView({ mode: 'video', url: real, isHls: false })
            }
            else tryNextLine()
          })
          .catch((err) => handleResolveFallbackError(seq, err))
        return
      }
    }
    tryNextLine()
  }

  const handleVideoError = (): void => {
    terminalMediaErrorRef.current = true
    handleNetworkSensitiveFailure(handleConfirmedVideoError)
  }

  const handleXifanMediaError = (failure: MediaFailure | null, playerError: string): void => {
    if (view.mode !== 'video' || !view.xifanAttempt || failedXifanAttemptRef.current === view.xifanAttempt) return
    failedXifanAttemptRef.current = view.xifanAttempt
    terminalMediaErrorRef.current = true
    if (failure && (failure.kind === 'cooldown' || failure.status === 429)) {
      stopActivePlayback()
      void showPlaybackError(mediaHttpError(429, failure.retryAfter), true)
      return
    }

    const error = new XifanMediaError(xifanLineName, failure, playerError)
    const showFailure = (): void => {
      const { title } = friendlyError(error)
      const evidence = failure?.kind === 'http' ? '已取得播放地址' : '已取得播放地址，网络可用'
      logXifanPlayback(`${title} · ${evidence} · ${error.message} · 等待手动切线或重试`, undefined, 'warn')
      stopActivePlayback()
      setView({ mode: 'error', err: error })
    }
    if (failure?.kind === 'http') showFailure()
    else handleNetworkSensitiveFailure(showFailure, error.message)
  }

  // ── HLS(Girigiri):hls.js 走 MSE 逐段喂,列表/分片/密钥全部经 mtmedia 代理 ──────
  // <video> 的 ref 回调:换集/换线路(key=url 变)、换播放形态、离开播放页时,React 会
  // 先用 null 调一次 —— 在这里把上一个元素收干净(见 detachVideo),再指向新的。
  // **必须 useCallback**:内联的 ref 回调每次渲染都是新函数,React 会在每次渲染时
  // 先用 null 再用元素回调一遍,那会变成「随便点个按钮就把正在播的视频掐了」。
  const setVideoEl = useCallback((el: HTMLVideoElement | null): void => {
    const prev = videoRef.current
    if (prev && prev !== el) detachVideo(prev)
    if (prev !== el) startupEventsRef.current = { ready: false, playing: false }
    videoRef.current = el
    mountedVideoKeyRef.current = el ? playbackKeyRef.current : ''
  }, [])

  const restorePlaybackPoint = useCallback(() => {
    const video = videoRef.current
    const point = resumePointRef.current
    if (!video || !point) return
    if (point.key !== playbackKeyRef.current) {
      resumePointRef.current = null
      return
    }
    try {
      const max = Number.isFinite(video.duration) && video.duration > 0
        ? Math.max(0, video.duration - 0.25)
        : point.time
      video.currentTime = Math.min(point.time, max)
    } catch { /* 元数据刚落地但时间轴尚不可写，等用户播放时继续 */ }
    if (point.shouldPlay) void video.play().catch(() => { /* 自动播放被拦就等用户点 */ })
  }, [])

  const handleMediaCanPlay = (): void => {
    if (startupEventsRef.current.ready) return
    startupEventsRef.current.ready = true
    logXifanPlayback(videoRef.current?.paused ? '媒体已就绪，等待点击播放' : '媒体已就绪')
  }

  const handleMediaPlaying = useCallback(() => {
    if (!startupEventsRef.current.playing) {
      startupEventsRef.current.playing = true
      logXifanPlayback('已开始播放')
    }
    resumePointRef.current = null
    networkInterruptedRef.current = false
    terminalMediaErrorRef.current = false
    if (navigator.onLine) setConnectivity('online')
  }, [logXifanPlayback])

  const handleMediaWaiting = useCallback(() => {
    if (!navigator.onLine) markNetworkInterrupted()
  }, [markNetworkInterrupted])

  // 播放区容器(16:9 盒子):自定义控制条的全屏目标 + 悬停时间提示的挂载点
  const playerBoxRef = useRef<HTMLDivElement | null>(null)
  const [playerFs, setPlayerFs] = useState(false)
  // 让 Tab 绕开原生控件(否则每停一站都甩出系统色黄框)+ 自己接管空格暂停。
  // 哨兵渲染在播放区两端,必须紧贴 <video>,焦点才能从这一侧直接跨到那一侧。
  const { preRef: tabHopPreRef, postRef: tabHopPostRef } = usePlayerKeys(videoRef)
  // 兜底回调用 ref 取最新的 —— 直接进 effect 依赖数组会让每次渲染都重建 hls 实例、打断播放。
  const onFatalRef = useRef<(error: Error) => void>(() => {})
  const onXifanMediaErrorRef = useRef<(failure: MediaFailure | null, reason: string) => void>(() => {})
  useEffect(() => {
    onXifanMediaErrorRef.current = handleXifanMediaError
    onFatalRef.current = (error) => {
      if (!isHttpResponseError(error)) {
        handleVideoError()
        return
      }
      terminalMediaErrorRef.current = true
      stopActivePlayback()
      setView({ mode: 'error', err: error })
    }
  })
  const handleNativeVideoError = async (video: HTMLVideoElement): Promise<void> => {
    if (view.mode !== 'video' || video !== videoRef.current || !video.error) return
    const seq = seqRef.current
    const reason = `媒体错误 ${video.error.code} · ${video.error.message}`
    const failure = await window.systemApi.getMediaFailure(view.url, Boolean(view.xifanAttempt)).catch((error: unknown) => {
      if (seqRef.current === seq) logXifanPlayback('读取媒体响应状态失败', error)
      return null
    })
    if (seqRef.current !== seq || video !== videoRef.current) return
    if (view.xifanAttempt) handleXifanMediaError(failure, reason)
    else if (failure && failure.kind !== 'transport') onFatalRef.current(mediaHttpError(failure.status, failure.retryAfter))
    else handleVideoError()
  }
  const onDashFailureRef = useRef<(error: unknown) => void>(() => {})
  useEffect(() => {
    onDashFailureRef.current = (error) => {
      terminalMediaErrorRef.current = true
      handleNetworkSensitiveFailure(() => {
        stopActivePlayback()
        setView({ mode: 'error', err: error })
      })
    }
  })

  useEffect(() => {
    if (view.mode !== 'video' || !view.isHls) return
    const video = videoRef.current
    if (!video) return
    if (!Hls.isSupported()) {
      setView({ mode: 'error', err: new Error('当前环境不支持 HLS 播放') })
      return
    }
    // hls.js 的 XHR 由 mtmedia 协议处理，列表内的分片和密钥也由主进程代理。
    const noRetry = { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 }
    const hls = new Hls({
      maxBufferLength: view.xifanAttempt ? 30 : 90,
      maxMaxBufferLength: view.xifanAttempt ? 30 : 120,
      maxBufferSize: 96 * 1000 * 1000,
      backBufferLength: 60,
      manifestLoadPolicy: { default: {
        maxTimeToFirstByteMs: 10_000,
        maxLoadTimeMs: 30_000,
        timeoutRetry: noRetry,
        errorRetry: noRetry,
      } },
      playlistLoadPolicy: { default: {
        maxTimeToFirstByteMs: 10_000,
        maxLoadTimeMs: 30_000,
        timeoutRetry: noRetry,
        errorRetry: noRetry,
      } },
      keyLoadPolicy: { default: {
        maxTimeToFirstByteMs: 10_000,
        maxLoadTimeMs: 30_000,
        timeoutRetry: noRetry,
        errorRetry: noRetry,
      } },
      fragLoadPolicy: { default: {
        maxTimeToFirstByteMs: 10_000,
        maxLoadTimeMs: 30_000,
        timeoutRetry: noRetry,
        errorRetry: noRetry,
      } },
    })
    hlsRef.current = hls
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (hlsRef.current !== hls) return
      const status = data.response?.code
      const httpError = status !== undefined && status >= 400 && status < 600
      if (!httpError && !data.fatal) return
      const xhr: unknown = data.networkDetails
      const retryAfter = xhr instanceof XMLHttpRequest ? xhr.getResponseHeader('retry-after') : null
      if (!view.xifanAttempt) {
        onFatalRef.current(httpError ? mediaHttpError(status, retryAfter) : data.error)
        return
      }

      const reason = `HLS ${data.details} · ${httpError ? `媒体代理 HTTP ${status}` : data.error.message}`
      if (status === 429) {
        onXifanMediaErrorRef.current({ kind: 'cooldown', status: 429, retryAfter }, reason)
        return
      }
      void window.systemApi.getMediaFailure(view.url, true).then(failure => {
        if (hlsRef.current === hls) onXifanMediaErrorRef.current(failure, reason)
      }, (error: unknown) => {
        if (hlsRef.current === hls) onXifanMediaErrorRef.current(null, `${reason} · 读取媒体状态失败 · ${String(error)}`)
      })
    })
    if (!startsPaused) {
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        void video.play().catch(() => { /* 自动播放被拦就等用户点一下 */ })
      })
    }
    hls.loadSource(toMediaProxy(view.url, view.xifanAttempt))
    hls.attachMedia(video)
    return () => {
      if (hlsRef.current === hls) hlsRef.current = null
      hls.destroy()
    }
  }, [view, startsPaused])

  // ── DASH(B 站):1080P 只存在于音视频分轨里(mp4 直链容器封顶 720P) ─────────────
  // 换集时沿用上次选的画质档,不用把 qn 塞进 effect 依赖(那会重建 player 打断播放)
  const qnRef = useRef<number | null>(null)
  useEffect(() => { qnRef.current = qn })

  useEffect(() => {
    if (view.mode !== 'dash') return
    const video = videoRef.current
    if (!video) return
    const dash = view.dash
    const playbackSeq = seqRef.current
    let cancelled = false
    const player = new shaka.Player()
    playerRef.current = player

    // ABR 必须关:选了 1080P 就该一直是 1080P,不能让自适应在背后偷偷降档
    // (外链播放器「选了没反应」正是用户投诉的点)。
    player.configure({
      abr: { enabled: false },
      manifest: { retryParameters: { maxAttempts: 1 } },
      streaming: { retryParameters: { maxAttempts: 1 } },
    })
    player.addEventListener('error', (e) => {
      if (cancelled || playerRef.current !== player || seqRef.current !== playbackSeq) return
      const detail = (e as unknown as { detail?: { code?: number; message?: string } }).detail
      onDashFailureRef.current(new Error(`B 站播放失败(shaka ${detail?.code ?? '?'})`))
    })

    void (async () => {
      try {
        await player.attach(video)
        // MPD 是自己拼的、没有远端地址,包成 data: URI 时 shaka 推断不出类型,要显式给 MIME。
        await player.load(biliMpdUri(dash), undefined, 'application/dash+xml')
        if (cancelled) return
        const tracks = pickVideoTracks(dash)
        // 沿用上次的档;这个稿件没有那一档(或首次进入)就取最高的
        const target = tracks.find((t) => t.id === qnRef.current)?.id ?? tracks[0]?.id ?? 0
        applyQuality(player, dash, target)
        setQn(target)
        await video.play().catch(() => { /* 自动播放被拦就等用户点一下 */ })
      } catch (err) {
        if (!cancelled && playerRef.current === player && seqRef.current === playbackSeq) {
          onDashFailureRef.current(err)
        }
      }
    })()

    return () => {
      cancelled = true
      if (playerRef.current === player) playerRef.current = null
      void player.destroy()
    }
  }, [view])

  // 切画质直接换 variant,不重新 load
  const selectQuality = (next: number): void => {
    if (next === qn || view.mode !== 'dash') return
    setQn(next)
    const player = playerRef.current
    if (player) applyQuality(player, view.dash, next)
  }

  const retry = (): void => {
    if (view.mode === 'error' && view.cooldown && view.cooldown.until > Date.now()) return
    if (data?.kind === 'xifan' && view.mode === 'error' && view.err instanceof XifanMediaError) {
      const failure = view.err.failure
      if (failure?.kind === 'http' && [401, 403, 410].includes(failure.status)) {
        refreshXifanKeyRef.current = playbackKeyRef.current
      }
    }
    networkInterruptedRef.current = false
    setConnectivity(navigator.onLine ? 'recovering' : 'offline')
    triedLinesRef.current = new Set() // 手动重试:重新给所有线路一次机会
    if (!data) setReloadTick((t) => t + 1)
    else setResolveTick((t) => t + 1)
  }

  const selectLine = (i: number): void => {
    if (i === lineIdx) return
    // 手动切走 = 用户放弃它,记为已试,之后自动兜底不再回到它;手动切回来仍允许。
    triedLinesRef.current.add(lineIdx)
    const eps = data?.lines[i]?.eps ?? []
    const hasEpisode = ep !== null && eps.some((episode) => episode.idx === ep)
    if (data?.kind === 'xifan') {
      logXifanPlayback(`手动切换到 ${data.lines[i].name}`)
      if (hasEpisode) rememberPlaybackPoint()
      const point = resumePointRef.current
      resumePointRef.current = hasEpisode && point?.key === playbackKeyRef.current
        ? { ...point, key: `${playbackSourceKey}:${i}:${ep}`, shouldPlay: false }
        : null
    } else if (ep !== null && !hasEpisode) {
      setEp(null)
    }
    setLineIdx(i)
  }

  const title = track ? (track.titleCn || track.title) : ''
  const eps = data?.lines[lineIdx]?.eps ?? []
  const currentEp = ep !== null ? eps.find((e) => e.idx === ep) : undefined

  // ── 两种布局共用的片段(内置源 / 嵌入页不各写一份) ──────────────────────────
  const header = (
    <div className="flex items-center gap-3 min-w-0">
      <button
        type="button"
        onClick={() => navigate(-1)}
        title="返回"
        className="p-1.5 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-surface-container transition-colors shrink-0"
      >
        <span className="material-symbols-outlined leading-none" style={{ fontSize: 20 }}>arrow_back</span>
      </button>
      <h1 className="text-lg md:text-2xl font-bold font-headline text-on-surface truncate">
        {title || '在线观看'}
      </h1>
      {currentEp && (
        <span className="shrink-0 font-label text-[11px] font-bold tracking-wider text-primary bg-primary/10 rounded-full px-2.5 py-1">
          {currentEp.label}
        </span>
      )}
    </div>
  )

  // 多站切换:实线 = 已关联,虚线 + 放大镜 = 未关联(点开才搜)
  const sourceSwitcher = (
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-label text-[10px] uppercase tracking-widest text-on-surface-variant/40 mr-1">播放源</span>
      {entries.map((e) => {
        const sel = e.key === entry?.key
        const bound = !!e.binding
        return (
          <button
            key={e.key}
            type="button"
            onClick={() => setSelKey(e.key)}
            title={bound ? (e.binding?.sourceTitle || e.label) : `${e.label} · 未关联,点击后在该站搜索并关联`}
            className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border font-label text-[11px] font-bold tracking-wider transition-colors ${
              sel
                ? 'border-primary/40 bg-primary/15 text-primary'
                : bound
                  ? 'border-transparent bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
                  : 'border-dashed border-outline-variant/40 bg-transparent text-on-surface-variant/50 hover:border-primary/40 hover:text-primary'
            }`}
          >
            {!bound && <span className="material-symbols-outlined leading-none" style={{ fontSize: 12 }}>search</span>}
            <span>{e.label}</span>
          </button>
        )
      })}
    </div>
  )

  // B 站登录态提示条 —— 画质档位由登录态决定,自研播放 / 番剧 webview 都要提示
  const biliAuthBar = needBiliAuth ? (
    <div className="flex flex-wrap items-center gap-2 rounded-lg bg-surface-container px-3 py-2 text-on-surface-variant/70">
      <span className="material-symbols-outlined leading-none shrink-0" style={{ fontSize: 14 }}>info</span>
      <span className="font-label text-[11px] tracking-wider">
        {biliLoggedIn ? 'B 站 · 已登录' : 'B 站 · 未登录最高只有 480P,登录后可选 1080P'}
      </span>
      {biliLoggedIn === false && (
        <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => setBiliQrOpen(true)}
            className="group inline-flex items-center gap-1 text-primary font-label text-[11px] font-bold tracking-wider"
          >
            <span className="material-symbols-outlined leading-none" style={{ fontSize: 13 }}>qr_code_2</span>
            <span className="group-hover:underline underline-offset-4">扫码登录</span>
          </button>
          <button
            type="button"
            onClick={() => setBiliSmsOpen(true)}
            className="group inline-flex items-center gap-1 text-primary font-label text-[11px] font-bold tracking-wider"
          >
            <span className="material-symbols-outlined leading-none" style={{ fontSize: 13 }}>sms</span>
            <span className="group-hover:underline underline-offset-4">短信登录</span>
          </button>
        </div>
      )}
      {biliLoggedIn === true && (
        <button
          type="button"
          onClick={handleBiliLogout}
          className="ml-auto text-on-surface-variant/50 hover:text-on-surface font-label text-[11px] tracking-wider transition-colors"
        >
          退出
        </button>
      )}
    </div>
  ) : null

  // 弹窗 + 自动关联轻提示
  const overlays = (
    <>
      {biliQrOpen && (
        <BiliLoginModal onClose={() => setBiliQrOpen(false)} onLoggedIn={() => handleBiliAuthChanged(true)} />
      )}
      {biliSmsOpen && (
        <BiliSmsLoginModal onClose={() => setBiliSmsOpen(false)} onLoggedIn={() => handleBiliAuthChanged(true)} />
      )}
      {toastText && (
        <div className="fixed bottom-6 right-6 z-50 flex items-center gap-2 rounded-xl bg-surface-container-high border border-outline-variant/20 px-4 py-3 shadow-2xl">
          <span className="material-symbols-outlined text-primary leading-none" style={{ fontSize: 18 }}>link</span>
          <span className="font-label text-xs text-on-surface">{toastText}</span>
        </div>
      )}
    </>
  )

  // ── 自定义源(webview 嵌真实播放页):整页固定高度、页面自身不滚动 ──────────────
  // webview 占满剩余高度,页面本身不产生第二条滚动条 —— 否则应用和网页两条滚动条并存
  // 鼠标压在 webview 上滚的永远是网页那条。全屏交给站点播放器自己的按钮。
  if (view.mode === 'embed') {
    return (
      <div className="flex h-full flex-col bg-background">
        <div className="shrink-0 px-4 md:px-8 pt-4 pb-3 space-y-3">
          {header}
          {sourceSwitcher}
          {biliAuthBar}
          {!view.isBili && (
            <p className="flex items-center gap-1.5 text-on-surface-variant/45">
              <span className="material-symbols-outlined leading-none shrink-0" style={{ fontSize: 13 }}>public</span>
              <span className="font-label text-[11px] tracking-wider">
                网页版播放 · 剧集、画质都在站点页里;点播放器自带的全屏按钮即可全屏观看
              </span>
            </p>
          )}
        </div>
        {/* B 站走 persist:bili(与登录窗同分区同 UA,第一方 cookie);其他站用独立的
            persist:webplay,把不受信站点的 cookie/storage 与应用默认会话隔开。 */}
        <div
          className={embedFs
            ? 'fixed inset-0 z-[80] bg-black'
            : 'relative flex-1 min-h-0 mx-4 md:mx-8 mb-4 overflow-hidden rounded-xl bg-black border border-outline-variant/10'}
        >
          <webview
            ref={setEmbedWebviewEl}
            key={`${view.url}#${webviewKey}`}
            src={view.url}
            partition={view.isBili ? 'persist:bili' : 'persist:webplay'}
            className="h-full w-full"
          />
        </div>
        {overlays}
      </div>
    )
  }

  // ── 内置源(稀饭/Girigiri/嗷呜/B 站自研):16:9 播放区 + 下方集数网格,页面正常滚动 ──
  return (
    <div className="relative min-h-full bg-background">
      <div className="max-w-[1400px] mx-auto px-4 md:px-8 py-6 space-y-5">
        {header}

        {!track ? (
          <div className="flex flex-col items-center gap-3 py-24 text-on-surface-variant/60">
            <span className="material-symbols-outlined" style={{ fontSize: 40 }}>link_off</span>
            <p className="font-label text-sm">没找到这条追番</p>
          </div>
        ) : (
          <>
            {/* 16:9 播放区(video / dash / 内联搜索 / 各占位态) */}
            <div
              ref={playerBoxRef}
              className={`relative w-full overflow-hidden bg-black ${playerFs ? 'h-full' : 'aspect-video rounded-xl'}`}
            >
              {(view.mode === 'video' || view.mode === 'dash') && (
                <span ref={tabHopPreRef} tabIndex={0} className="pointer-events-none absolute h-px w-px opacity-0" />
              )}
              {view.mode === 'video' && (
                <video
                  key={videoKey}
                  ref={setVideoEl}
                  // HLS 由 hls.js 经 MSE 喂，不设 src；MP4 由媒体代理提供给原生 video。
                  src={view.isHls ? undefined : toMediaProxy(view.url, view.xifanAttempt)}
                  autoPlay={!startsPaused}
                  preload={startsPaused ? 'auto' : undefined}
                  className="h-full w-full object-contain"
                  // HLS 由播放器事件统一处理，原生 video error 不再触发第二次失败处理。
                  onError={view.isHls ? undefined : (event) => { void handleNativeVideoError(event.currentTarget) }}
                  onLoadedMetadata={restorePlaybackPoint}
                  onCanPlay={handleMediaCanPlay}
                  onWaiting={handleMediaWaiting}
                  onStalled={handleMediaWaiting}
                  onPlaying={handleMediaPlaying}
                />
              )}
              {view.mode === 'dash' && (
                // DASH 由 shaka 经 MSE 喂,不设 src、不挂 onError(失败走 shaka 的 error 事件)
                <video
                  ref={setVideoEl}
                  autoPlay
                  className="h-full w-full object-contain"
                  onLoadedMetadata={restorePlaybackPoint}
                  onWaiting={handleMediaWaiting}
                  onStalled={handleMediaWaiting}
                  onPlaying={handleMediaPlaying}
                />
              )}
              {(view.mode === 'video' || view.mode === 'dash') && (
                <span ref={tabHopPostRef} tabIndex={0} className="pointer-events-none absolute h-px w-px opacity-0" />
              )}
              {(view.mode === 'video' || view.mode === 'dash') && (
                <PlayerControls
                  videoRef={videoRef}
                  containerRef={playerBoxRef}
                  videoKey={videoKey}
                  onFullscreenChange={setPlayerFs}
                />
              )}
              {connectivity !== 'online' && ['video', 'dash', 'loading'].includes(view.mode) && (
                <div className="absolute left-1/2 top-3 z-30 flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/15 bg-black/70 px-3 py-1.5 text-white shadow-lg backdrop-blur-sm">
                  <span className="flex items-center gap-1.5 font-label text-[11px] tracking-wider whitespace-nowrap">
                    <span className="material-symbols-outlined leading-none" style={{ fontSize: 14 }}>
                      {connectivity === 'offline' ? 'wifi_off' : 'sync'}
                    </span>
                    {connectivity === 'offline'
                      ? '网络已断开，恢复后继续当前线路'
                      : connectivity === 'checking'
                        ? '正在确认网络状态…'
                        : '网络已恢复，正在续播…'}
                  </span>
                  {connectivity === 'offline' && (
                    <button
                      type="button"
                      onClick={() => void retryConnectivity()}
                      className="ml-1 inline-grid h-6 w-6 place-items-center rounded-full text-white/70 hover:bg-white/10 hover:text-white"
                      title="重试当前线路"
                      aria-label="重试当前线路"
                    >
                      <span className="material-symbols-outlined leading-none" style={{ fontSize: 14 }}>refresh</span>
                    </button>
                  )}
                </div>
              )}
              {/* `!entry.binding` 是兜底不变量:view 与 entry 分属两次 setState,可能差一帧,
                  已绑定的源绝不该挂搜索面板(它一挂载就会自动发搜索请求)。 */}
              {view.mode === 'search' && entry?.builtin && !entry.binding && track && (
                <div className="flex h-full items-center justify-center overflow-y-auto p-4 md:p-6">
                  <InlineSourceSearch
                    key={entry.builtin}
                    source={entry.builtin}
                    bgmId={track.bgmId}
                    initialKeyword={track.titleCn || track.title}
                    aliases={track.aliases}
                    onBound={(card) => setToastText(`已自动关联 ${entry.label} ·「${card.title}」,下次直接播放`)}
                  />
                </div>
              )}
              {view.mode === 'loading' && (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-on-surface-variant/70">
                  <span className="material-symbols-outlined animate-spin" style={{ fontSize: 32 }}>progress_activity</span>
                  <span className="font-label text-xs tracking-widest">解析播放地址中…</span>
                </div>
              )}
              {view.mode === 'none' && (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-on-surface-variant/50">
                  <span className="material-symbols-outlined" style={{ fontSize: 40 }}>smart_display</span>
                  <span className="font-label text-xs tracking-widest">选一集开始播放</span>
                </div>
              )}
              {view.mode === 'error' && (
                <div className="flex h-full items-center justify-center overflow-y-auto p-6">
                  <ErrorPanel error={view.err} onRetry={retry} playbackCooldown={view.cooldown} retryLabel={isXifanSelected ? '重试' : undefined} />
                </div>
              )}
            </div>

            {biliAuthBar}

            {sourceSwitcher}

            {/* 画质:只列该稿件**真有**的档(dash.video 与 accept_quality 求交),
                避免外链播放器那种「菜单里摆着 1080P、点了没反应」。 */}
            {view.mode === 'dash' && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-label text-[10px] uppercase tracking-widest text-on-surface-variant/40 mr-1">画质</span>
                {pickVideoTracks(view.dash).map((t) => {
                  const label = view.dash.qualities.find((q) => q.qn === t.id)?.label ?? `${t.height}P`
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => selectQuality(t.id)}
                      className={`px-2.5 py-1 rounded-md border font-label text-[10px] font-bold tracking-wider transition-colors ${
                        t.id === qn
                          ? 'border-primary/40 bg-primary/15 text-primary'
                          : 'border-transparent bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
                      }`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            )}

            {/* 站内线路(仅多线路时显示) */}
            {data && data.lines.length > 1 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-label text-[10px] uppercase tracking-widest text-on-surface-variant/40 mr-1">线路</span>
                {data.lines.map((l, i) => (
                  <button
                    key={`${l.name}-${i}`}
                    type="button"
                    onClick={() => selectLine(i)}
                    className={`px-2.5 py-1 rounded-md border font-label text-[10px] font-bold tracking-wider transition-colors ${
                      i === lineIdx
                        ? 'border-primary/40 bg-primary/15 text-primary'
                        : 'border-transparent bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
                    }`}
                  >
                    {l.name || `线路 ${i + 1}`}
                  </button>
                ))}
              </div>
            )}

            {/* 集数网格 */}
            {data && eps.length > 0 && (
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2 border-b border-outline-variant/20 pb-2 flex-wrap">
                  <div className="flex items-baseline gap-2">
                    <h2 className="font-label text-xs font-bold uppercase tracking-widest text-on-surface-variant">选集</h2>
                    <span className="font-label text-[10px] text-on-surface-variant/40">{eps.length} 集</span>
                  </div>
                  {track && (
                    <div className="flex items-center gap-1.5">
                      {track.goodEpisodes.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setOnlyGoodEps((v) => !v)}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-label text-[10px] uppercase tracking-widest transition-colors ${
                            onlyGoodEps
                              ? 'bg-amber-400/15 text-amber-600'
                              : 'text-on-surface-variant/55 hover:text-on-surface hover:bg-surface-container-high'
                          }`}
                        >
                          <span className="material-symbols-outlined leading-none" style={{ fontSize: 13 }}>filter_alt</span>
                          <span>仅看鉴赏神回</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setGoodEpsOpen(true)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-on-surface-variant/55 hover:text-amber-600 hover:bg-amber-400/10 font-label text-[10px] uppercase tracking-widest transition-colors"
                      >
                        <span
                          className="material-symbols-outlined leading-none"
                          style={{ fontSize: 13, fontVariationSettings: track.goodEpisodes.length > 0 ? "'FILL' 1" : "'FILL' 0" }}
                        >
                          auto_awesome
                        </span>
                        <span>标记鉴赏神回</span>
                      </button>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(3rem,1fr))] gap-2">
                  {(onlyGoodEps && track ? eps.filter((e) => track.goodEpisodes.includes(e.idx)) : eps).map((e) => {
                    const isGood = track?.goodEpisodes.includes(e.idx) ?? false
                    const note = isGood ? track?.goodEpisodeNotes[e.idx] : undefined
                    // 有备注的走自定义 NoteTip(hover 快、内容完整);没备注的沿用原生 title 显示集标签就够了。
                    return (
                      <button
                        key={e.idx}
                        type="button"
                        onClick={() => setEp(e.idx)}
                        title={note ? undefined : e.label}
                        onMouseEnter={note ? (ev) => showNoteTip(note, ev.currentTarget.getBoundingClientRect()) : undefined}
                        onMouseLeave={note ? hideNoteTip : undefined}
                        className={`relative aspect-square rounded-lg px-1 flex items-center justify-center font-label text-xs font-medium transition-colors overflow-hidden ${
                          e.idx === ep
                            ? 'bg-primary text-on-primary'
                            : isGood
                              ? 'bg-amber-400/15 text-amber-600 hover:bg-amber-400/25'
                              : 'bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
                        }`}
                      >
                        <span className="truncate">{epShort(e)}</span>
                        {isGood && (
                          <span
                            className={`material-symbols-outlined absolute top-0.5 right-0.5 leading-none pointer-events-none ${
                              e.idx === ep ? 'text-on-primary' : 'text-amber-500'
                            }`}
                            style={{ fontSize: 10, fontVariationSettings: "'FILL' 1" }}
                          >
                            auto_awesome
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </section>
            )}
            {noteHoverTip && <NoteTip text={noteHoverTip.text} anchor={noteHoverTip.anchor} />}
            {goodEpsOpen && track && (
              <GoodEpisodesEditor
                animeTitle={track.titleCn || track.title}
                episodes={track.goodEpisodes}
                notes={track.goodEpisodeNotes}
                totalEpisodes={track.totalEpisodes}
                episode={track.episode}
                onChange={(next) => animeTrackStore.upsert({ bgmId: track.bgmId, goodEpisodes: next })}
                onSetNote={(epNum, note) => animeTrackStore.setGoodEpisodeNote(track.bgmId, epNum, note)}
                onClose={() => setGoodEpsOpen(false)}
              />
            )}
          </>
        )}
      </div>

      {overlays}
    </div>
  )
}

// ── 未绑定内置源的内联搜索面板 ──────────────────────────────────────────────
// 业务逻辑全在 useSourceSearch(与 SearchDownload / SearchSourceModal 共用),这里只是
// 播放页形态的 UI。挑中候选 → 写回 binding → 父组件的 entry 带上 binding → 自动开播。
function InlineSourceSearch({
  source, bgmId, initialKeyword, aliases, onBound,
}: {
  source: Source
  bgmId: number
  initialKeyword: string
  aliases: string[]
  onBound: (card: SearchCard) => void
}): JSX.Element {
  const [keyword, setKeyword] = useState(initialKeyword)
  const [captchaInput, setCaptchaInput] = useState('')
  const [binding, setBinding] = useState(false)
  const { state, search, refreshCaptcha, verifyCaptcha } = useSourceSearch(source, { initialKeyword })

  const pick = async (card: SearchCard): Promise<void> => {
    setBinding(true)
    try {
      // Aowu 的 card.key 是 /v/{id} 合成 URL,写 binding 前先换成用户可分享的
      // /w/{token}(与 MyAnime 补绑流程一致);失败不阻塞,sourceKey 仍可用。
      let sourceUrl: string | undefined
      if (card.source === 'Aowu') {
        try {
          sourceUrl = await window.aowuApi.resolveShareUrl(card.key)
        } catch (err) {
          console.warn('[OnlinePlayer] aowu resolveShareUrl failed:', err)
        }
      }
      animeTrackStore.bind(
        { bgmId },
        { source: card.source, sourceTitle: card.title, sourceKey: card.key, sourceUrl },
      )
      onBound(card)
    } finally {
      setBinding(false)
    }
  }

  const busy = state.status === 'searching' || state.status === 'verifying' || binding

  // 换关键词的小工具行:输入框 + 重搜 + 别名快捷 chips(BGM 别名,点了直接搜)
  const searchRow = (
    <div className="mt-3 space-y-2">
      <div className="flex items-center gap-2">
        <input
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !busy) void search(keyword) }}
          spellCheck={false}
          className="flex-1 min-w-0 bg-surface-container border border-outline-variant/30 rounded-lg px-3 py-2 text-xs font-label text-on-surface outline-none focus:border-primary/60 transition-colors"
        />
        <button
          type="button"
          onClick={() => void search(keyword)}
          disabled={!keyword.trim() || busy}
          className="px-3 py-2 rounded-lg bg-surface-container-highest text-on-surface-variant font-label text-[11px] tracking-wider hover:text-on-surface transition-colors disabled:opacity-40"
        >
          重搜
        </button>
      </div>
      {aliases.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-label text-[10px] text-on-surface-variant/35">别名</span>
          {aliases.slice(0, 4).map((a) => (
            <button
              key={a}
              type="button"
              onClick={() => { setKeyword(a); void search(a) }}
              disabled={busy}
              className="px-2 py-0.5 rounded-md bg-surface-container text-on-surface-variant/60 hover:text-primary font-label text-[10px] tracking-wider transition-colors disabled:opacity-40"
            >
              {a}
            </button>
          ))}
        </div>
      )}
    </div>
  )

  return (
    <div className="w-[440px] max-w-full rounded-2xl bg-surface-container-high border border-outline-variant/20 p-5 text-left">
      {(state.status === 'idle' || state.status === 'searching' || state.status === 'verifying' || binding) && (
        <div className="flex flex-col items-center justify-center py-8 gap-3 text-on-surface-variant/60">
          <span className="material-symbols-outlined animate-spin text-primary/60" style={{ fontSize: 28 }}>progress_activity</span>
          <span className="font-label text-[11px] tracking-widest">
            {binding ? '正在关联…' : state.status === 'verifying' ? '正在验证…' : `正在 ${source} 搜索「${keyword}」…`}
          </span>
        </div>
      )}

      {state.status === 'captcha' && !binding && (
        <div>
          <div className="flex items-center gap-2 mb-3 text-on-surface">
            <span className="material-symbols-outlined text-primary leading-none" style={{ fontSize: 18 }}>password</span>
            <span className="font-label text-sm font-bold">{source} 需要验证码</span>
          </div>
          <div className="flex items-center gap-3 mb-3">
            <img
              src={`data:image/gif;base64,${state.imageB64}`}
              alt="captcha"
              className="h-11 rounded-lg border border-outline-variant/20 cursor-pointer"
              title="点击换一张"
              onClick={() => { setCaptchaInput(''); void refreshCaptcha() }}
            />
            <input
              value={captchaInput}
              onChange={(e) => setCaptchaInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && captchaInput.trim()) { const c = captchaInput.trim(); setCaptchaInput(''); void verifyCaptcha(c) } }}
              placeholder="输入验证码"
              autoFocus
              className="flex-1 min-w-0 bg-surface-container border border-outline-variant/30 rounded-lg px-3 py-2.5 text-sm font-label tracking-[0.2em] outline-none focus:border-primary/60 transition-colors"
            />
          </div>
          {state.error && <p className="font-label text-xs text-error mb-2">{state.error}</p>}
          <button
            type="button"
            onClick={() => { const c = captchaInput.trim(); if (!c) return; setCaptchaInput(''); void verifyCaptcha(c) }}
            disabled={!captchaInput.trim()}
            className="w-full py-2.5 rounded-lg bg-primary text-on-primary font-label text-xs font-bold tracking-wider hover:bg-primary/90 transition-colors disabled:opacity-40"
          >
            确认并搜索
          </button>
          <p className="mt-2 text-[10px] font-label text-on-surface-variant/40">与搜索下载页同一套验证码流程,只在点开该站时才会出现</p>
        </div>
      )}

      {state.status === 'results' && !binding && (
        <div>
          <div className="flex items-center gap-2 mb-1 text-on-surface">
            <span className="material-symbols-outlined text-primary leading-none" style={{ fontSize: 18 }}>travel_explore</span>
            <span className="font-label text-sm font-bold">在 {source} 找到 {state.cards.length} 个结果</span>
          </div>
          <p className="text-[10px] font-label text-on-surface-variant/40 mb-3">挑一个开始播放 —— 选中会自动关联,下次直接播</p>
          <ul className="flex flex-col gap-1.5 max-h-56 overflow-y-auto pr-1 custom-scrollbar">
            {state.cards.map((card) => (
              <li key={card.key}>
                <button
                  type="button"
                  onClick={() => void pick(card)}
                  className="group w-full flex items-center gap-3 px-3 py-2 rounded-xl bg-surface-container hover:bg-primary/10 border border-transparent hover:border-primary/30 transition-colors text-left"
                >
                  {card.cover ? (
                    <img src={card.cover} alt="" loading="lazy" className="w-9 h-12 object-cover rounded shrink-0 bg-surface-container-highest" />
                  ) : (
                    <div className="w-9 h-12 rounded bg-surface-container-highest shrink-0 flex items-center justify-center">
                      <span className="material-symbols-outlined text-on-surface-variant/30" style={{ fontSize: 16 }}>image</span>
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-on-surface truncate">{card.title}</div>
                    <div className="text-[10px] font-label text-on-surface-variant/50 mt-0.5">
                      {[card.year, card.tag, card.count].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <span className="material-symbols-outlined text-primary opacity-0 group-hover:opacity-100 transition-opacity leading-none" style={{ fontSize: 18 }}>play_arrow</span>
                </button>
              </li>
            ))}
          </ul>
          {searchRow}
        </div>
      )}

      {state.status === 'empty' && !binding && (
        <div>
          <div className="flex items-center gap-2 mb-1 text-on-surface">
            <span className="material-symbols-outlined text-on-surface-variant leading-none" style={{ fontSize: 18 }}>search_off</span>
            <span className="font-label text-sm font-bold">{source} 没搜到「{keyword}」</span>
          </div>
          <p className="text-[10px] font-label text-on-surface-variant/40 leading-relaxed">
            该站可能没有这部番。可以换个关键词重搜,或切换其他播放源。
          </p>
          {searchRow}
        </div>
      )}

      {state.status === 'error' && !binding && (
        <div>
          <ErrorPanel error={state.message} compact onRetry={() => void search(keyword)} />
          {searchRow}
        </div>
      )}
    </div>
  )
}
