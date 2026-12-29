// 元数据和图片分开限速，磁盘读取不占图床名额
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bgmDisplayPath } from '../../shared/cover-image'
import { validCover } from './cover-validation'
import { getBgmCoverThumb } from './cover-webp'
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
const TYPE_BY_EXT: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' }

export type CoverRequestPriority = 'high' | 'low'

export class CoverError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export interface CoverImage { source: string; contentType: string; body: Buffer<ArrayBuffer> }

interface Waiter {
  priority: CoverRequestPriority
  wake: () => void
  reject: (error: CoverError) => void
}

interface RequestQueue {
  scheduleWait<T>(request: () => Promise<T>, priority: CoverRequestPriority, onWaiter?: (promote: () => void) => void): Promise<T>
  noteRateLimit(): void
}

function createRequestQueue(opts: { maxQueue: number; maxConcurrent: number; minGapMs: number; reserveForeground?: boolean }): RequestQueue {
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
    if (running < opts.maxConcurrent && (!opts.reserveForeground || priority === 'high' || running === 0)) {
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
      if (running < opts.maxConcurrent) {
        running++
        waiter.wake()
      } else highWaiting.push(waiter)
    }
    return { acquired, promote }
  }

  function release(): void {
    const next = highWaiting.shift() ?? (!opts.reserveForeground || running === 1 ? lowWaiting.shift() : undefined)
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
const imageQueue = createRequestQueue({ maxQueue: IMAGE_MAX_QUEUE, maxConcurrent: IMAGE_MAX_CONCURRENT, minGapMs: IMAGE_REQUEST_GAP_MS, reserveForeground: true })

const inflight = new Map<string, { job: Promise<CoverImage>; join: (priority: CoverRequestPriority) => void }>()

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

async function readCached(base: string): Promise<CoverImage | null> {
  for (const [ext, contentType] of Object.entries(TYPE_BY_EXT)) {
    try {
      const body = await readFile(base + '.' + ext)
      if (await validCover(body, contentType)) return { contentType, body, source: 'disk-image' }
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
  if (upstream.status !== 200 || !upstream.body) {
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
  if (!await validCover(body, contentType)) throw new CoverError('invalid cover bytes', 502)
  return { contentType, body, source: 'upstream' }
}

function cacheBase(path: string): string {
  return join(cacheDir, createHash('sha1').update(path).digest('hex'))
}

export async function localCoverPreview(path: string) {
  const local = await readCached(cacheBase(path))
  const original = path.replace(/^\/r\/\d{2,4}(?=\/pic\/)/, '')
  return local ?? (original !== path ? readCached(cacheBase(original)) : null)
}

export function getBgmCover(path: string, priority: CoverRequestPriority = 'high', webp = true, beforeFetch?: () => void): Promise<CoverImage> {
  if (!webp || !path.startsWith('/r/')) return loadImage(path, priority, beforeFetch)
  return getBgmCoverThumb(path, priority, effective => loadImage(path, effective, beforeFetch), joined => {
    // 番库补全是串行的；同图还有其他请求时，不能用单个条目的检查结果取消共用下载
    beforeFetch = undefined
    inflight.get(path)?.join(joined)
  })
}

// 预览和原图下载的语义不同，预览允许复用小图，但不能把它缓存在原图 URL 下
export async function getBgmPreview(path: string): Promise<CoverImage> {
  const original = await readCached(cacheBase(path))
  return original ?? getBgmCover(bgmDisplayPath(path))
}

function loadImage(path: string, priority: CoverRequestPriority, beforeFetch?: () => void): Promise<CoverImage> {
  const existing = inflight.get(path)
  if (existing) {
    existing.join(priority)
    return existing.job
  }
  const base = cacheBase(path)
  let promoteWaiter: () => void = () => undefined
  let promoted = priority === 'high'
  const job = (async () => {
    const cached = await readCached(base)
    if (cached) return cached
    // 仅移除尺寸前缀，不按条目 ID 猜版本，也不把小图作为原图返回
    const original = path.replace(/^\/r\/\d{2,4}(?=\/pic\/)/, '')
    if (original !== path) {
      const local = await readCached(cacheBase(original))
      if (local) return { ...local, source: 'disk-original' }
      const active = inflight.get(original)
      if (active) {
        active.join(promoted ? 'high' : 'low')
        return active.job
      }
    }
    return scheduleBgmImageRequest(async () => {
      beforeFetch?.()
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
    join: (priority: CoverRequestPriority) => {
      beforeFetch = undefined
      if (priority !== 'high') return
      promoted = true
      promoteWaiter()
    },
  }
  inflight.set(path, entry)
  const clear = () => { if (inflight.get(path) === entry) inflight.delete(path) }
  job.then(clear, clear)
  return job
}
