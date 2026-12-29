import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from 'hono'
import { validCover } from './cover-validation'
import type { CoverImage, CoverRequestPriority } from './cover-proxy'
import { dataDir } from '../data-dir'

const execFileAsync = promisify(execFile)
const cacheDir = join(dataDir, 'bgm-cover-cache')
mkdirSync(cacheDir, { recursive: true })

export const BGM_THUMB_WIDTH = 360
export const BGM_THUMB_QUALITY = 78
export const FILE_THUMB_WIDTH = 440
export const FILE_THUMB_QUALITY = 80
const MIN_CONVERT_BYTES = 4096
const MAX_COMPACT_WEBP_BYTES = 24 * 1024
const MAX_ENCODE_CONCURRENT = 2
const MAX_MEMORY_ENTRIES = 512
const MAX_MEMORY_BYTES = 16 * 1024 * 1024

type Encoder = 'cwebp' | 'ffmpeg' | null
let encoderPromise: Promise<Encoder> | undefined
let warnedNoEncoder = false

let encodeRunning = 0
const encodeWaiting: Array<() => void> = []
const warmWaiting: Array<() => void> = []

const bgmThumbJobs = new Map<string, { job: Promise<CoverImage>; priority: CoverRequestPriority; join: (priority: CoverRequestPriority) => void }>()
const derivedJobs = new Map<string, Promise<{ mime: string; bytes: Uint8Array }>>()
const memoryThumbs = new Map<string, Uint8Array>()
let memoryThumbBytes = 0

export function acceptsWebp(acceptHeader: string | undefined): boolean {
  return /(?:^|[,\s])image\/webp(?=$|[;,\s])/i.test(acceptHeader ?? '')
}

export function wantsOriginalCover(c: Context): boolean {
  return c.req.query('orig') === '1' || c.req.query('raw') === '1' || !acceptsWebp(c.req.header('Accept'))
}

export function intactWebp(body: Uint8Array): boolean {
  if (body.length < 12) return false
  const buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return false
  return buf.readUInt32LE(4) + 8 <= body.length
}

export function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (!intactWebp(bytes) || bytes.length < 30) return false
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 12
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'VP8X' && offset + 9 <= buf.length && (buf[offset + 8] & 0x02) !== 0) return true
    if (id === 'ANIM') return true
    offset += 8 + size + (size & 1)
  }
  return false
}

export function parseImageWidth(bytes: Uint8Array, mime: string): number | null {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (mime === 'image/png') {
    if (buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') return buf.readUInt32BE(16)
    return null
  }
  if (mime === 'image/webp') {
    if (buf.length < 30) return null
    const chunk = buf.toString('ascii', 12, 16)
    if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return buf.readUInt16LE(26) & 0x3fff
    }
    if (chunk === 'VP8L' && buf[20] === 0x2f) {
      return 1 + ((buf[21] | (buf[22] << 8)) & 0x3fff)
    }
    if (chunk === 'VP8X') {
      return 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
    }
    return null
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
    let i = 2
    while (i + 4 < buf.length) {
      while (i < buf.length && buf[i] !== 0xff) i++
      while (i < buf.length && buf[i] === 0xff) i++
      if (i >= buf.length) break
      const marker = buf[i++]
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (marker === 0xd9 || marker === 0xda) break
      if (i + 2 > buf.length) break
      const segLen = buf.readUInt16BE(i)
      if (segLen < 2 || i + segLen > buf.length) break
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
      if (isSof && i + 7 < buf.length) return buf.readUInt16BE(i + 5)
      i += segLen
    }
  }
  return null
}

async function detectEncoder(): Promise<Encoder> {
  if (process.env.MAPLETOOLS_DISABLE_WEBP_ENCODE === '1') return null
  try {
    await execFileAsync('cwebp', ['-version'], { timeout: 2000, windowsHide: true })
    return 'cwebp'
  } catch { /* check ffmpeg next */ }
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 3000, windowsHide: true })
    if (/\blibwebp\b/.test(stdout)) return 'ffmpeg'
  } catch { /* no ffmpeg with libwebp */ }
  if (!warnedNoEncoder) {
    warnedNoEncoder = true
    console.warn('[cover-webp] 未检测到 cwebp 或支持 libwebp 的 ffmpeg，回退原图')
  }
  return null
}

function resolveEncoder(): Promise<Encoder> {
  encoderPromise ??= detectEncoder()
  return encoderPromise
}

async function withEncodeSlot<T>(priority: CoverRequestPriority, task: () => Promise<T>): Promise<T> {
  const warm = priority === 'low'
  if (encodeRunning >= (warm ? 1 : MAX_ENCODE_CONCURRENT)) {
    const waiting = warm ? warmWaiting : encodeWaiting
    await new Promise<void>(resolve => waiting.push(resolve))
  } else encodeRunning++
  try {
    return await task()
  } finally {
    // 唤醒时直接交接当前名额，等待者再自增会让计数永久超过上限
    const next = encodeWaiting.shift() ?? (encodeRunning === 1 ? warmWaiting.shift() : undefined)
    if (next) next()
    else encodeRunning--
  }
}

export async function encodeCoverWebp(
  bytes: Uint8Array,
  mime: string,
  opts: { maxWidth: number; quality: number; priority?: CoverRequestPriority },
): Promise<Buffer<ArrayBuffer> | null> {
  const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime
  if (normalizedMime !== 'image/jpeg' && normalizedMime !== 'image/png' && normalizedMime !== 'image/webp') {
    return null
  }
  if (bytes.length < MIN_CONVERT_BYTES) return null
  if (normalizedMime === 'image/webp' && isAnimatedWebp(bytes)) return null
  const width = parseImageWidth(bytes, normalizedMime)
  if (normalizedMime === 'image/webp' && bytes.length <= MAX_COMPACT_WEBP_BYTES && width !== null && width <= opts.maxWidth) {
    return null
  }
  const encoder = await resolveEncoder()
  if (!encoder) return null

  const ext = normalizedMime === 'image/png' ? 'png' : normalizedMime === 'image/webp' ? 'webp' : 'jpg'
  const id = randomUUID()
  const inPath = join(tmpdir(), `mt-cover-${id}.${ext}`)
  const outPath = join(tmpdir(), `mt-cover-${id}.webp`)

  return withEncodeSlot(opts.priority ?? 'high', async () => {
    try {
      await writeFile(inPath, bytes)
      if (encoder === 'cwebp') {
        const args = ['-q', String(opts.quality), '-mt']
        if (width === null || width > opts.maxWidth) args.push('-resize', String(opts.maxWidth), '0')
        args.push('-quiet', inPath, '-o', outPath)
        await execFileAsync('cwebp', args, { timeout: 10_000, windowsHide: true })
      } else {
        const args = [
          '-hide_banner', '-loglevel', 'error',
          '-i', inPath,
          '-frames:v', '1',
          '-vf', `scale='min(${opts.maxWidth},iw)':-1`,
          '-c:v', 'libwebp',
          '-quality', String(opts.quality),
          '-y', outPath,
        ]
        await execFileAsync('ffmpeg', args, { timeout: 10_000, windowsHide: true })
      }
      const out = await readFile(outPath)
      if (!intactWebp(out) || out.length >= bytes.length || !await validCover(out, 'image/webp')) return null
      return out
    } catch (error) {
      console.warn('[cover-webp] 缩略图编码失败:', error instanceof Error ? error.message : error)
      return null
    } finally {
      await unlink(inPath).catch(() => undefined)
      await unlink(outPath).catch(() => undefined)
    }
  })
}

export function getBgmCoverThumb(
  path: string,
  priority: CoverRequestPriority,
  loadSource: (priority: CoverRequestPriority) => Promise<CoverImage>,
  onJoin: (priority: CoverRequestPriority) => void,
): Promise<CoverImage> {
  const existing = bgmThumbJobs.get(path)
  if (existing) {
    if (priority === 'high') existing.priority = 'high'
    existing.join(priority)
    return existing.job
  }

  const base = join(cacheDir, createHash('sha1').update(path).digest('hex'))
  const thumbFile = `${base}.w${BGM_THUMB_WIDTH}.webp`
  const job = (async () => {
    try {
      const cached = await readFile(thumbFile)
      if (intactWebp(cached) && await validCover(cached, 'image/webp')) {
        return { contentType: 'image/webp', body: cached, source: 'disk-webp' }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const orig = await loadSource(bgmThumbJobs.get(path)?.priority ?? priority)
    const converted = await encodeCoverWebp(orig.body, orig.contentType, {
      maxWidth: BGM_THUMB_WIDTH,
      quality: BGM_THUMB_QUALITY,
      priority: bgmThumbJobs.get(path)?.priority ?? priority,
    })
    if (!converted) return orig
    const tmp = `${base}.w${BGM_THUMB_WIDTH}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    try {
      await writeFile(tmp, converted)
      await rename(tmp, thumbFile)
    } catch (error) {
      console.warn('[cover] 缩略图落盘失败', error)
      await unlink(tmp).catch(() => undefined)
    }
    return { contentType: 'image/webp', body: converted, source: orig.source + '-encoded' }
  })()

  bgmThumbJobs.set(path, { job, priority, join: onJoin })
  const clear = () => { if (bgmThumbJobs.get(path)?.job === job) bgmThumbJobs.delete(path) }
  job.then(clear, clear)
  return job
}

function setMemoryThumb(key: string, bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_MEMORY_BYTES) return
  const existing = memoryThumbs.get(key)
  if (existing) {
    memoryThumbBytes -= existing.byteLength
    memoryThumbs.delete(key)
  }
  while ((memoryThumbs.size >= MAX_MEMORY_ENTRIES || memoryThumbBytes + bytes.byteLength > MAX_MEMORY_BYTES) && memoryThumbs.size > 0) {
    const oldestKey = memoryThumbs.keys().next().value!
    const oldestVal = memoryThumbs.get(oldestKey)!
    memoryThumbBytes -= oldestVal.byteLength
    memoryThumbs.delete(oldestKey)
  }
  memoryThumbs.set(key, bytes)
  memoryThumbBytes += bytes.byteLength
}

export function getDerivedCoverThumb(
  bytes: Uint8Array,
  mime: string,
  opts: { maxWidth?: number; quality?: number } = {},
): Promise<{ mime: string; bytes: Uint8Array }> {
  const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime
  if (normalizedMime !== 'image/jpeg' && normalizedMime !== 'image/png' && normalizedMime !== 'image/webp') {
    return Promise.resolve({ mime: normalizedMime, bytes })
  }
  if (bytes.length < MIN_CONVERT_BYTES) {
    return Promise.resolve({ mime: normalizedMime, bytes })
  }
  const maxWidth = opts.maxWidth ?? FILE_THUMB_WIDTH
  const quality = opts.quality ?? FILE_THUMB_QUALITY
  const key = createHash('sha1').update(bytes).update(`:${maxWidth}:${quality}`).digest('hex')

  const cached = memoryThumbs.get(key)
  if (cached) {
    memoryThumbs.delete(key)
    memoryThumbs.set(key, cached)
    return Promise.resolve({ mime: 'image/webp', bytes: cached })
  }

  const runningJob = derivedJobs.get(key)
  if (runningJob) return runningJob

  const job = (async () => {
    const converted = await encodeCoverWebp(bytes, normalizedMime, { maxWidth, quality })
    if (!converted) return { mime: normalizedMime, bytes }
    const view = new Uint8Array(converted.buffer, converted.byteOffset, converted.byteLength)
    setMemoryThumb(key, view)
    return { mime: 'image/webp', bytes: view }
  })()

  derivedJobs.set(key, job)
  const clear = () => { if (derivedJobs.get(key) === job) derivedJobs.delete(key) }
  job.then(clear, clear)
  return job
}

export function clearDerivedCoverThumbCacheForTest(): void {
  memoryThumbs.clear()
  memoryThumbBytes = 0
}
