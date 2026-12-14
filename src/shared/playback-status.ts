export type XifanRateLimitStage = 'detail' | 'signing' | 'media'

export interface XifanPlaybackCooldown {
  until: number
  code: string
  stage: XifanRateLimitStage
}

export type MediaTransportPhase = 'headers' | 'body'

export type UpstreamMediaFailure =
  | { kind: 'http'; host: string; status: number; retryAfter: string | null }
  | { kind: 'transport'; host: string; phase: MediaTransportPhase; reason: string; status: 502 | 504; retryAfter: null }

export type MediaFailure = UpstreamMediaFailure | { kind: 'cooldown'; status: 429; retryAfter: string | null }

export function describeUpstreamMediaFailure(failure: UpstreamMediaFailure): string {
  const host = `媒体节点 ${failure.host}`
  if (failure.kind === 'http') return `${host} 返回 HTTP ${failure.status}`
  const phase = failure.phase === 'headers' ? '未收到 HTTP 响应' : '读取媒体数据中断'
  return `${host} · ${phase} · ${failure.reason}`
}

export function remainingPlaybackSeconds(until: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((until - now) / 1000))
}

export function formatPlaybackWait(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  const left = seconds % 60
  if (!minutes) return `${left} 秒`
  return left ? `${minutes} 分 ${left} 秒` : `${minutes} 分钟`
}

export const xifanRateLimitStageName: Record<XifanRateLimitStage, string> = {
  detail: '读取选集',
  signing: '播放签发',
  media: '媒体取流',
}
