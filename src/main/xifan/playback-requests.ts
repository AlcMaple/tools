import { NextError } from '../../../web/shared/xifan-next'

const ADDRESS_REUSE_MS = 60_000
const MAX_ADDRESSES = 64
const DEFAULT_COOLDOWN_SECONDS = 60

export interface XifanPlaybackCooldown {
  until: number
  code: string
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

  guard(): void {
    const cooldown = this.readCooldown()
    const remaining = cooldown ? Math.ceil((cooldown.until - this.now()) / 1000) : 0
    if (cooldown && remaining > 0) {
      throw new NextError(cooldown.code, '稀饭播放地址签发仍在冷却', 429, remaining)
    }
  }

  async resolve(
    session: AbortSignal,
    key: string,
    sign: (signal: AbortSignal) => Promise<string>,
    forceRefresh: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted()
    const cached = this.cachedAddress(session, key)
    if (cached && !forceRefresh) return cached
    this.guard()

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
        if (!(error instanceof NextError) || (error.status !== 429 && error.code !== 'rate_limited')) throw error
        const seconds = error.retryAfter !== null && error.retryAfter >= 0
          ? Math.max(1, Math.ceil(error.retryAfter))
          : DEFAULT_COOLDOWN_SECONDS
        const now = this.now()
        const until = now + seconds * 1000
        this.writeCooldown({
          until: Number.isSafeInteger(until) && until <= 8.64e15 ? until : now + DEFAULT_COOLDOWN_SECONDS * 1000,
          code: error.code,
        })
        throw new NextError(error.code, error.message, 429, error.retryAfter)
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
