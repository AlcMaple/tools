import { safeStorage } from 'electron'
import { JsonStore } from '../shared/json-store'
import { netRequest } from '../shared/net-request'
import { DESKTOP_USER_AGENT } from '../shared/download-types'
import { RateLimiter } from '../shared/rate-limit'
import { parseRetryAfter } from '../shared/http-client'
import { logInfo } from '../shared/logger'
import { NextClient, NEXT_ORIGIN, nextAnimeId, parseNextAuth } from '../../../web/shared/xifan-next'
import { XifanPlaybackRequests, type XifanPlaybackCooldown } from './playback-requests'

const authStore = new JsonStore<string>('xifan-next-auth.json', value => typeof value === 'string' ? value : '')
const limiter = new RateLimiter({ minGapMs: 400, jitterMs: 200, name: 'xifan-next' })
const signingLimiter = new RateLimiter({ minGapMs: 2000, jitterMs: 250, name: 'xifan-playback' })
const cooldownStore = new JsonStore<XifanPlaybackCooldown | null>('xifan-playback-cooldown.json', (raw) => {
  if (!raw || typeof raw !== 'object') return null
  const { until, code } = raw as Partial<XifanPlaybackCooldown>
  return typeof until === 'number' && Number.isSafeInteger(until) && typeof code === 'string' ? { until, code } : null
})
const playbackRequests = new XifanPlaybackRequests(
  () => cooldownStore.current(),
  (cooldown) => {
    cooldownStore.set(cooldown)
    logInfo('xifan', `播放地址签发限流（${cooldown.code}），冷却至 ${new Date(cooldown.until).toLocaleTimeString('zh-CN', { hour12: false })}`)
  },
  (signal) => signingLimiter.wait(signal),
)
let accountChanges = 0

const client = new NextClient(async (url, method, headers, body, signal) => {
  const response = await limiter.schedule(() => netRequest(url, { method, headers: { ...headers, 'User-Agent': DESKTOP_USER_AGENT, Referer: `${NEXT_ORIGIN}/` }, body, signal, timeoutMs: 20_000, maxBytes: 8 * 1024 * 1024, redirect: 'manual' }), signal)
  const retry = parseRetryAfter(response.headers['retry-after'])
  return { status: response.status, body: response.body.toString('utf8'), retryAfter: retry === null ? undefined : String(retry) }
}, async () => {
  const encrypted = await authStore.read()
  if (!encrypted) return null
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据存储暂不可用')
  return parseNextAuth(JSON.parse(safeStorage.decryptString(Buffer.from(encrypted, 'base64'))))
}, async auth => {
  if (!auth) { authStore.set(''); return }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据存储暂不可用，登录信息未保存')
  authStore.set(safeStorage.encryptString(JSON.stringify(auth)).toString('base64'))
})

export interface XifanSearchResult {
  title: string
  cover: string
  episode: string
  year: string
  area: string
  watch_url: string
  detail_url: string
}
export interface XifanSource {
  idx: number
  name: string
  template: string | null
  ep1: string
  epPage: string
  epLabels: string[]
  episodeNumbers: number[]
}
export interface XifanWatchInfo { title: string; id: string; total: number; sources: XifanSource[] }
export interface XifanAuthStatus { loggedIn: boolean }

export async function getCaptcha(): Promise<{ image_b64: string }> {
  throw new Error('稀饭新版不再使用图片验证码，请使用邮箱登录')
}
export async function verifyCaptcha(_code: string): Promise<{ success: boolean }> {
  throw new Error('稀饭新版搜索无需图片验证码，请重新搜索')
}
export async function getXifanAuthStatus(): Promise<XifanAuthStatus> { return { loggedIn: await client.status() } }
async function changeAccount(action: () => Promise<void>): Promise<void> {
  accountChanges++
  try { await action() } finally { accountChanges-- }
}

export async function login(email: string, password: string, _verify: string): Promise<{ success: boolean; message: string }> {
  await changeAccount(() => client.login(email, password))
  return { success: true, message: '登录成功' }
}
export async function logout(): Promise<XifanAuthStatus> { await changeAccount(() => client.logout()); return { loggedIn: false } }
export async function search(keyword: string): Promise<XifanSearchResult[] | { needs_captcha: true }> {
  return (await client.search(keyword)).map(h => ({ title: h.title, cover: h.cover, episode: h.episode, year: h.year, area: h.area, watch_url: `${NEXT_ORIGIN}/anime/${h.id}`, detail_url: `${NEXT_ORIGIN}/anime/${h.id}` }))
}
export async function watch(watchUrl: string, _preferCache = false): Promise<XifanWatchInfo> {
  const detail = await client.detail(nextAnimeId(watchUrl))
  const sources = detail.sources.map((source): XifanSource => {
    const titles = new Map<number, string>()
    for (const episode of source.episodes) {
      if (!titles.has(episode.number)) titles.set(episode.number, episode.title)
    }
    const episodeNumbers = [...titles.keys()].sort((a, b) => a - b)
    return {
      idx: source.id,
      name: source.name,
      template: null,
      ep1: '',
      epPage: `${NEXT_ORIGIN}/anime/${detail.id}?sourceId=${source.id}&episode={ep}`,
      epLabels: Array.from({ length: Math.max(0, ...episodeNumbers) }, (_, i) => titles.get(i + 1) ?? '暂无资源'),
      episodeNumbers,
    }
  })
  return {
    title: detail.title,
    id: String(detail.id),
    total: Math.max(0, ...sources.map(source => source.epLabels.length)),
    sources,
  }
}
export async function resolveEpPlaybackUrl(_template: string | null, epPage: string, ep: number, forceRefresh = false, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted()
  if (accountChanges > 0) throw new Error('稀饭账号正在切换，请稍后操作')
  if (!Number.isSafeInteger(ep) || ep < 1) throw new Error('集数无效')
  const id = nextAnimeId(epPage)
  const session = client.sessionSignal
  const url = new URL(epPage)
  const sourceId = url.searchParams.get('sourceId')
  const sourceCode = url.searchParams.get('source')
  const keyFor = (line: number): string => `${id}:${ep}:${line}`
  if (sourceId !== null && !forceRefresh) {
    const cached = playbackRequests.cachedAddress(session, keyFor(Number(sourceId)))
    if (cached) return cached
  }
  playbackRequests.guard()
  const detail = await client.detail(id)
  signal?.throwIfAborted()
  if (session.aborted) throw new Error('稀饭登录状态已改变，请重新操作')
  const source = sourceId !== null ? detail.sources.find(s => s.id === Number(sourceId))
    : sourceCode !== null ? detail.sources.find(s => s.code === sourceCode) : detail.sources[0]
  if (!source) throw new Error('该稀饭线路已调整，请重新选择线路')
  if (!source.episodes.some(episode => episode.number === ep)) throw new Error('稀饭这条线路尚未提供该集')
  return playbackRequests.resolve(session, keyFor(source.id), async (requestSignal) =>
    (await client.playback(id, ep, source.id, requestSignal)).url, forceRefresh, signal)
}
export async function resolveEpRealUrl(epPage: string, ep: number, signal?: AbortSignal): Promise<string | null> { return resolveEpPlaybackUrl(null, epPage, ep, false, signal) }
export async function resolveAllSources(animeId: string, _sources: XifanSource[]): Promise<XifanSource[]> {
  return (await watch(`${NEXT_ORIGIN}/anime/${animeId}`)).sources
}
