import { setTimeout as sleep } from 'node:timers/promises'

export class SourcePaused extends Error {}

export function checkSourceResponse(status: number, verificationRequired: boolean): void {
  if (verificationRequired) throw new SourcePaused('来源要求访问验证')
  if (status === 403 || status === 429 || status >= 500) throw new SourcePaused('来源 HTTP ' + status)
  if (status >= 400) throw new Error('来源 HTTP ' + status)
}

interface Batch {
  signal: AbortSignal
  run: () => Promise<void>
  reject: (reason: unknown) => void
  cancel: () => void
}

// 整批持有执行权，换用户也保留上一集结束后的冷却时间
export class EpisodeQueue {
  private waiting: Batch[] = []
  private running = false
  private nextAt = 0
  private paused = false

  enqueue<T>(episodes: readonly number[], signal: AbortSignal,
    resolveEpisode: (episode: number, signal: AbortSignal) => Promise<T>): Promise<T[]> {
    if (this.paused) return Promise.reject(new SourcePaused('来源已暂停'))
    if (signal.aborted) return Promise.reject(signal.reason)
    if (this.waiting.length >= 50) return Promise.reject(new Error('取址队列已满'))
    const ids = [...episodes]
    return new Promise((resolve, reject) => {
      const batch: Batch = {
        signal, reject,
        cancel: () => {
          const index = this.waiting.indexOf(batch)
          if (index < 0) return
          this.waiting.splice(index, 1)
          reject(signal.reason)
        },
        run: async () => {
          const results: T[] = []
          for (const id of ids) {
            while (this.nextAt > performance.now()) {
              await sleep(Math.ceil(this.nextAt - performance.now()), undefined, { signal })
            }
            signal.throwIfAborted()
            try {
              results.push(await resolveEpisode(id, signal))
            } finally {
              // 每多一批排队就多留一秒，最多六秒，不按用户分别计时
              this.nextAt = performance.now() + 4000 + Math.min(2, this.waiting.length) * 1000
            }
            signal.throwIfAborted()
          }
          resolve(results)
        },
      }
      this.waiting.push(batch)
      signal.addEventListener('abort', batch.cancel, { once: true })
      void this.drain()
    })
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.waiting.length) {
        const batch = this.waiting.shift()!
        batch.signal.removeEventListener('abort', batch.cancel)
        if (this.paused) {
          batch.reject(new SourcePaused('来源已暂停'))
          continue
        }
        try {
          await batch.run()
        } catch (error) {
          if (error instanceof SourcePaused) this.paused = true
          batch.reject(error)
        }
      }
    } finally {
      this.running = false
    }
  }
}

export const episodeQueue = new EpisodeQueue()
