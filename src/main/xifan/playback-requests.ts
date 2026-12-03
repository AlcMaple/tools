import { NextError } from '../../../web/shared/xifan-next'
import { remainingPlaybackSeconds, xifanRateLimitStageName, type XifanPlaybackCooldown, type XifanRateLimitStage } from '../../shared/playback-status'

const ADDRESS_REUSE_MS = 60_000
const MAX_ADDRESSES = 64
const DEFAULT_COOLDOWN_SECONDS = 60

export class PlaybackCooldownError extends NextError {
  constructor(cooldown: XifanPlaybackCooldown, now: number) {
    super(cooldown.code, `稀饭${xifanRateLimitStageName[cooldown.stage]}仍在冷却`, 429,
      remainingPlaybackSeconds(cooldown.until, now))
  }
}

interface PendingAddress {
  controller: AbortController
  result: Promise<string>
  callers: number
  finished: boolean
}

interface SessionAddresses {
  cached: Map<string, { url: string; until: number }>
  pending: Map<string, PendingAddress>
}

export class XifanPlaybackRequests {
  private readonly sessions = new WeakMap<AbortSignal, SessionAddresses>()
  private queue = Promise.resolve()

  constructor(
    private readonly readCooldown: () => XifanPlaybackCooldown | null,
    private readonly writeCooldown: (cooldown: XifanPlaybackCooldown) => void,
    private readonly waitForRequest: (signal: AbortSignal) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  cachedAddress(session: AbortSignal, key: string): string | undefined {
    session.throwIfAborted()
    const cache = this.sessions.get(session)?.cached
    const hit = cache?.get(key)
    if (hit && hit.until > this.now()) return hit.url
    cache?.delete(key)
    return undefined
  }

  activeCooldown(): XifanPlaybackCooldown | null {
    const cooldown = this.readCooldown()
    return cooldown && cooldown.until > this.now() ? cooldown : null
  }

  guard(): void {
    const cooldown = this.activeCooldown()
    if (cooldown) throw new PlaybackCooldownError(cooldown, this.now())
  }

  recordCooldown(stage: XifanRateLimitStage, code: string, retryAfter: number | null): XifanPlaybackCooldown {
    const now = this.now()
    const seconds = retryAfter !== null && Number.isFinite(retryAfter) && retryAfter >= 0
      ? Math.max(1, Math.ceil(retryAfter))
      : DEFAULT_COOLDOWN_SECONDS
    const advisedUntil = now + seconds * 1000
    const until = Number.isSafeInteger(advisedUntil) && advisedUntil <= 8.64e15
      ? advisedUntil : now + DEFAULT_COOLDOWN_SECONDS * 1000
    const active = this.activeCooldown()
    if (active && active.until >= until) return active
    const cooldown = { until, code, stage }
    this.writeCooldown(cooldown)
    return cooldown
  }

  async resolve(
    session: AbortSignal,
    key: string,
    sign: (signal: AbortSignal) => Promise<string>,
    forceRefresh: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted()
    this.guard()
    const cached = this.cachedAddress(session, key)
    if (cached && !forceRefresh) return cached

    let addresses = this.sessions.get(session)
    if (!addresses) {
      addresses = { cached: new Map(), pending: new Map() }
      this.sessions.set(session, addresses)
    }
    if (forceRefresh) addresses.cached.delete(key)
    const pending = addresses.pending.get(key)
    if (pending && !pending.controller.signal.aborted) return this.join(pending, signal)

    const controller = new AbortController()
    const requestSignal = AbortSignal.any([controller.signal, session])
    const cache = addresses.cached
    const pendingByKey = addresses.pending
    const result = this.queue.then(async () => {
      requestSignal.throwIfAborted()
      this.guard()
      await this.waitForRequest(requestSignal)
      requestSignal.throwIfAborted()
      this.guard()
      try {
        const url = await sign(requestSignal)
        requestSignal.throwIfAborted()
        if (cache.size >= MAX_ADDRESSES) {
          const oldest = cache.keys().next().value
          if (oldest !== undefined) cache.delete(oldest)
        }
        cache.set(key, { url, until: this.now() + ADDRESS_REUSE_MS })
        return url
      } catch (error) {
        if (!(error instanceof NextError) || error instanceof PlaybackCooldownError
          || (error.status !== 429 && error.code !== 'rate_limited')) throw error
        const cooldown = this.recordCooldown('signing', error.code, error.retryAfter)
        throw new NextError(error.code, error.message, 429, remainingPlaybackSeconds(cooldown.until, this.now()))
      }
    })
    // 必须等上一笔签发收到响应再放行，已排队的请求也要看到刚返回的 429。
    this.queue = result.then(() => undefined, () => undefined)
    const job = { controller, result, callers: 0, finished: false }
    pendingByKey.set(key, job)
    const finish = (): void => {
      job.finished = true
      if (pendingByKey.get(key) === job) pendingByKey.delete(key)
    }
    void result.then(finish, finish)
    return this.join(job, signal)
  }

  private async join(job: PendingAddress, signal?: AbortSignal): Promise<string> {
    job.callers++
    let onAbort: (() => void) | undefined
    try {
      if (!signal) return await job.result
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      return await Promise.race([job.result, aborted])
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      job.callers--
      if (job.callers === 0 && !job.finished) job.controller.abort()
    }
  }
}
