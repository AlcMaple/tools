// BGM 封面代理的取图层：磁盘缓存 + 在途去重 + 与旧封面查条目共用的上游队列。
//
// 并发上限不能约束一批请求的速率，旧百科封面还会先查 BGM 条目。两种请求共用错峰队列；
// 两个请求可同时进行，慢图不应阻塞整批封面的起步。
// 一旦收到 429，停止尚未发出的请求，避免继续延长上游惩罚。这里不自动重试。
// 图床封面 URL 带内容 hash，取到一次就落盘，后续可直接从磁盘返回。
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sniffCoverMime } from '../../shared/cover-image'
import { dataDir } from '../data-dir'
import { noteBgmRequest } from './bgm-health'

const cacheDir = join(dataDir, 'bgm-cover-cache')
mkdirSync(cacheDir, { recursive: true })

const META_MAX_QUEUE = 80
const META_MAX_CONCURRENT = 2
const META_REQUEST_GAP_MS = 1000
const IMAGE_MAX_QUEUE = 120
const IMAGE_MAX_CONCURRENT = 4
const IMAGE_REQUEST_GAP_MS = 150
const MAX_BYTES = 8 * 1024 * 1024
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
const TYPE_BY_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

export type CoverRequestPriority = 'high' | 'low'

export class CoverError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export interface CoverImage { contentType: string; body: Buffer<ArrayBuffer> }

interface Waiter {
  priority: CoverRequestPriority
  wake: () => void
  reject: (error: CoverError) => void
}

interface RequestQueue {
  scheduleWait<T>(request: () => Promise<T>, priority: CoverRequestPriority, onWaiter?: (promote: () => void) => void): Promise<T>
  noteRateLimit(): void
}

function createRequestQueue(opts: { maxQueue: number; maxConcurrent: number; minGapMs: number }): RequestQueue {
  const highWaiting: Waiter[] = []
  const lowWaiting: Waiter[] = []
  let running = 0
  let nextRequestAt = 0
  let limitedUntil = 0

  function acquireWithPromote(priority: CoverRequestPriority): { acquired: Promise<void>; promote: () => void } {
    if (Date.now() < limitedUntil) {
      return {
        acquired: Promise.reject(new CoverError('BGM cover rate limited', 503)),
        promote: () => undefined,
      }
    }
    if (running < opts.maxConcurrent) {
      running++
      return { acquired: Promise.resolve(), promote: () => undefined }
    }
    const total = highWaiting.length + lowWaiting.length
    if (total >= opts.maxQueue) {
      if (priority === 'low' || !lowWaiting.length) {
        return {
          acquired: Promise.reject(new CoverError('cover queue full', 503)),
          promote: () => undefined,
        }
      }
      // 前台高优请求为队满让出一位，先让阻塞队列尾部的后台任务优雅退出。
      const evicted = lowWaiting.pop()
      evicted?.reject(new CoverError('cover queue full', 503))
    }
    let waiter!: Waiter
    const acquired = new Promise<void>((resolve, reject) => {
      waiter = { priority, wake: resolve, reject }
      if (priority === 'high') highWaiting.push(waiter)
      else lowWaiting.push(waiter)
    })
    const promote = () => {
      if (waiter.priority === 'high') return
      const idx = lowWaiting.indexOf(waiter)
      if (idx === -1) return
      lowWaiting.splice(idx, 1)
      waiter.priority = 'high'
      highWaiting.push(waiter)
    }
    return { acquired, promote }
  }

  function release(): void {
    const next = highWaiting.shift() ?? lowWaiting.shift()
    if (next) next.wake()
    else running--
  }

  async function scheduleWait<T>(
    request: () => Promise<T>,
    priority: CoverRequestPriority = 'high',
    onWaiter?: (promote: () => void) => void,
  ): Promise<T> {
    const { acquired, promote } = acquireWithPromote(priority)
    onWaiter?.(promote)
    await acquired
    try {
      const startAt = Math.max(Date.now(), nextRequestAt)
      nextRequestAt = startAt + opts.minGapMs
      const delay = startAt - Date.now()
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      if (Date.now() < limitedUntil) throw new CoverError('BGM cover rate limited', 503)
      return await request()
    } finally {
      release()
    }
  }

  return {
    scheduleWait,
    noteRateLimit: () => { limitedUntil = Math.max(limitedUntil, Date.now() + 15 * 60_000) },
  }
}

const metadataQueue = createRequestQueue({ maxQueue: META_MAX_QUEUE, maxConcurrent: META_MAX_CONCURRENT, minGapMs: META_REQUEST_GAP_MS })
const imageQueue = createRequestQueue({ maxQueue: IMAGE_MAX_QUEUE, maxConcurrent: IMAGE_MAX_CONCURRENT, minGapMs: IMAGE_REQUEST_GAP_MS })

const inflight = new Map<string, { job: Promise<CoverImage>; promote: () => void }>()

export function scheduleBgmMetadataRequest<T>(request: () => Promise<T>, priority: CoverRequestPriority = 'high'): Promise<T> {
  return metadataQueue.scheduleWait(request, priority)
}

export function scheduleBgmImageRequest<T>(
  request: () => Promise<T>,
  priority: CoverRequestPriority = 'high',
  onWaiter?: (promote: () => void) => void,
): Promise<T> {
  return imageQueue.scheduleWait(request, priority, onWaiter)
}

export const scheduleBgmCoverRequest = scheduleBgmMetadataRequest

export function noteMetadataRateLimit(): void {
  metadataQueue.noteRateLimit()
}

export function noteImageRateLimit(): void {
  imageQueue.noteRateLimit()
}

export function noteCoverRateLimit(): void {
  metadataQueue.noteRateLimit()
}

// 只拦明显截断和伪图片，不把文件头尾检查当成完整解码
function intact(body: Buffer, mime: string): boolean {
  const type = sniffCoverMime(body)
  if (!type || type !== (mime === 'image/jpg' ? 'image/jpeg' : mime)) return false
  if (type === 'image/webp') return body.readUInt32LE(4) + 8 <= body.length
  if (type === 'image/jpeg') return body.includes(Buffer.from([0xff, 0xd9]), Math.max(3, body.length - 32))
  if (type === 'image/png') return body.includes(Buffer.from('IEND'), 8)
  return body.length > 13 && body.includes(0x3b, 13)
}

async function readCached(base: string): Promise<CoverImage | null> {
  for (const [ext, contentType] of Object.entries(TYPE_BY_EXT)) {
    try {
      const body = await readFile(base + '.' + ext)
      if (intact(body, contentType)) return { contentType, body }
      console.warn('[cover] invalid disk image', base.slice(-12), ext, body.length)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return null
}

async function fetchUpstream(path: string): Promise<CoverImage> {
  const url = `https://lain.bgm.tv${path}`
  let upstream: Response
  try {
    upstream = await fetch(url, {
      headers: { 'User-Agent': 'MapleTools-Web/0.1 (https://github.com/AlcMaple/tools)' },
      signal: AbortSignal.timeout(15000),
    })
  } catch (error) {
    noteBgmRequest(url, null)
    throw error
  }
  noteBgmRequest(url, upstream.status)
  if (upstream.status === 429) noteImageRateLimit()
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel()
    throw new CoverError(`upstream HTTP ${upstream.status}`, upstream.status === 404 ? 404 : 502)
  }
  const contentType = upstream.headers.get('content-type')?.split(';', 1)[0]?.toLowerCase() ?? ''
  if (!EXT[contentType]) {
    await upstream.body.cancel()
    throw new CoverError(`unexpected content-type ${contentType}`, 502)
  }
  // 读完整张再落盘/发缓存头；流中途断掉不能把半张图永久缓存。
  const reader = upstream.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BYTES) throw new CoverError('cover exceeds 8 MiB', 502)
      chunks.push(value)
    }
    if (!size) throw new CoverError('empty cover', 502)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const body = Buffer.concat(chunks, size)
  if (!intact(body, contentType)) throw new CoverError('invalid cover bytes', 404)
  return { contentType, body }
}

export function getBgmCover(path: string, priority: CoverRequestPriority = 'high'): Promise<CoverImage> {
  const existing = inflight.get(path)
  if (existing) {
    if (priority === 'high') existing.promote()
    return existing.job
  }
  const base = join(cacheDir, createHash('sha1').update(path).digest('hex'))
  let promoteWaiter: () => void = () => undefined
  let promoted = priority === 'high'
  const job = (async () => {
    const cached = await readCached(base)
    if (cached) return cached
    return scheduleBgmImageRequest(async () => {
      const image = await fetchUpstream(path)
      const tmp = `${base}.tmp-${process.pid}`
      await writeFile(tmp, image.body)
      await rename(tmp, `${base}.${EXT[image.contentType]}`)
      return image
    }, promoted ? 'high' : 'low', (promote) => {
      promoteWaiter = promote
      if (promoted) promoteWaiter()
    })
  })()
  const entry = {
    job,
    promote: () => {
      promoted = true
      promoteWaiter()
    },
  }
  inflight.set(path, entry)
  const clear = () => { if (inflight.get(path) === entry) inflight.delete(path) }
  job.then(clear, clear)
  return job
}
