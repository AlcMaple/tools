import { formatPlaybackWait, remainingPlaybackSeconds, xifanRateLimitStageName, type XifanPlaybackCooldown } from '../../shared/playback-status'
import { parseRetryAfter } from '../shared/http-client'
import { JsonStore } from '../shared/json-store'
import { logInfo } from '../shared/logger'
import { RateLimiter } from '../shared/rate-limit'
import { XifanPlaybackRequests } from './playback-requests'

const signingLimiter = new RateLimiter({ minGapMs: 2000, jitterMs: 250, name: 'xifan-playback' })
const mediaLimiter = new RateLimiter({ minGapMs: 400, jitterMs: 0, name: 'xifan-media' })
const cooldownStore = new JsonStore<XifanPlaybackCooldown | null>('xifan-playback-cooldown.json', raw => {
  if (!raw || typeof raw !== 'object') return null
  const { until, code, stage } = raw as Partial<XifanPlaybackCooldown>
  if (typeof until !== 'number' || !Number.isSafeInteger(until) || typeof code !== 'string') return null
  return { until, code, stage: stage === 'detail' || stage === 'media' ? stage : 'signing' }
})

// 429 发生时，源站已声明暂停。未结束的播放请求和即将分配的媒体块共用同一停发信号。
let mediaGate = new AbortController()

export const xifanPlaybackRequests = new XifanPlaybackRequests(
  () => cooldownStore.current(),
  (cooldown) => {
    cooldownStore.set(cooldown)
    mediaGate.abort()
    const wait = formatPlaybackWait(remainingPlaybackSeconds(cooldown.until))
    const end = new Date(cooldown.until).toLocaleTimeString('zh-CN', { hour12: false })
    logInfo('xifan', `${xifanRateLimitStageName[cooldown.stage]}收到 HTTP 429（${cooldown.code}）· 暂停请求 ${wait} · 可重试时间 ${end}`)
  },
  signal => signingLimiter.wait(signal),
)

export function xifanMediaSignal(): AbortSignal {
  if (mediaGate.signal.aborted && !xifanPlaybackRequests.activeCooldown()) mediaGate = new AbortController()
  return mediaGate.signal
}

export async function waitForXifanMedia(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await mediaLimiter.wait(signal)
  signal.throwIfAborted()
}

export function recordXifanMedia429(retryAfter: string | null): XifanPlaybackCooldown {
  return xifanPlaybackRequests.recordCooldown('media', 'HTTP_429', parseRetryAfter(retryAfter ?? undefined))
}
