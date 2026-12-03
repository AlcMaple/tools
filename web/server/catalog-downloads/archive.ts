import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import type { Context } from 'hono'
import { sign, verify } from 'hono/jwt'
import { ZipFile } from 'yazl'
import { completeEpisodeFiles, type EpisodeDownload } from '../../shared/catalog-downloads'
import { clientIp, rateLimited } from '../auth'
import { db } from '../db'
import { fetchPublicFile } from '../http'
import { AUTH_SECRET } from '../secrets'
import { readManual } from './links'
import { downloadSubject } from './subject'

const TICKET_SECONDS = 120
const active = new Set<string>()
const sessionVersion = db.prepare('SELECT token_version FROM users WHERE id=?')

interface ArchiveTicket {
  scope: 'catalog-episode-zip'
  id: number
  revision: string
  season?: string
  uid?: number
  tv?: number
  exp: number
}

export async function issueArchiveTicket(c: Context, id: number, episodes: number, season: string | undefined,
  session: { uid: number; tv: number } | null): Promise<Response> {
  if (rateLimited(`catalog-zip-ticket:${session?.uid ?? clientIp(c)}`, 15, 60_000)) return c.json({ error: '下载链接准备太频繁，请稍后再试' }, 429)
  const manual = readManual(id)
  if (!completeEpisodeFiles(manual, episodes)) return c.json({ error: '还没有收齐整季的单集文件直链' }, 409)
  const payload: ArchiveTicket = {
    scope: 'catalog-episode-zip', id, revision: manual.revision, season, uid: session?.uid, tv: session?.tv,
    exp: Math.floor(Date.now() / 1000) + TICKET_SECONDS,
  }
  const ticket = await sign({ ...payload }, AUTH_SECRET, 'HS256')
  return c.json({ url: `/api/catalog/${id}/downloads?${new URLSearchParams({ source: 'archive', ticket })}`, expiresIn: TICKET_SECONDS })
}

async function readTicket(c: Context, id: number): Promise<ArchiveTicket | null> {
  const token = c.req.query('ticket')
  if (!token || token.length > 2048) return null
  try {
    const p = await verify(token, AUTH_SECRET, 'HS256') as unknown as Partial<ArchiveTicket>
    if (p.scope !== 'catalog-episode-zip' || p.id !== id || typeof p.revision !== 'string' || typeof p.exp !== 'number') return null
    if (p.uid !== undefined) {
      const current = sessionVersion.get(p.uid) as { token_version: number } | undefined
      if (!current || current.token_version !== p.tv) return null
    }
    return p as ArchiveTicket
  } catch { return null }
}

const fileExt = /\.(mp4|mkv|webm|m4v|avi|mov|ts|m2ts|wmv|flv|rmvb|zip|7z|rar)(?=$|["'#?&])/i
const mimeExt: Record<string, string> = { 'video/x-matroska': 'mkv', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/mp2t': 'ts', 'application/zip': 'zip', 'application/x-7z-compressed': '7z' }

function episodeError(episode: number, error: unknown): Error {
  const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined
  const detail = cause?.code === 'PRIVATE_FILE_ADDRESS' ? '源站地址不属于公网'
    : error instanceof Error && error.name === 'TimeoutError' ? '源站响应超时'
      : error instanceof Error && error.message === 'fetch failed' ? '无法连接文件源站'
        : error instanceof Error ? error.message : '文件读取失败'
  return new Error(`第 ${episode} 集 ${detail}`, { cause: error })
}

async function openEpisode(file: EpisodeDownload, parent: AbortSignal) {
  const request = new AbortController()
  const signal = AbortSignal.any([parent, request.signal])
  const timeout = setTimeout(() => request.abort(new DOMException('文件响应超时', 'TimeoutError')), 20_000)
  try {
    const response = await fetchPublicFile(file.url, signal)
    const type = (response.headers.get('content-type') ?? '').split(';', 1)[0].toLowerCase()
    const disposition = response.headers.get('content-disposition') ?? ''
    const suffix = disposition.match(fileExt)?.[1] ?? (response.url || file.url).match(fileExt)?.[1] ?? mimeExt[type]
    const packageType = /^(?:video\/(?!mp2t-playlist)|application\/(?:octet-stream|zip|x-zip-compressed|x-7z-compressed|vnd\.rar|x-rar-compressed))/i.test(type)
    if (response.status !== 200 || !response.body || (!packageType && !(suffix && !type))) {
      await response.body?.cancel()
      throw new Error(response.status !== 200 ? `源站返回 HTTP ${response.status}` : '源站没有返回可打包的文件')
    }
    const declaredSize = Number(response.headers.get('content-length'))
    const size = !response.headers.get('content-encoding') && declaredSize > 0 && Number.isSafeInteger(declaredSize) ? declaredSize : undefined
    const body = response.body
    const stream = Readable.from((async function* () {
      const reader = body.getReader()
      let complete = false
      try {
        for (;;) {
          const idle = setTimeout(() => request.abort(new DOMException('源站传输超时', 'TimeoutError')), 45_000)
          const part = await reader.read().finally(() => clearTimeout(idle))
          if (part.done) { complete = true; break }
          yield Buffer.from(part.value.buffer, part.value.byteOffset, part.value.byteLength)
        }
      } finally {
        if (!complete && !signal.aborted) await reader.cancel()
        reader.releaseLock()
      }
    })(), { objectMode: false, signal })
    return { stream, size, suffix: (suffix || 'bin').toLowerCase() }
  } catch (error) {
    throw episodeError(file.episode, error)
  } finally { clearTimeout(timeout) }
}

function archiveHeaders(c: Context, title: string, id: number): void {
  const name = title.replace(/[<>:"/\\|?*\p{Cc}]/gu, ' ').trim().slice(0, 100) || `番剧 ${id}`
  c.header('Content-Type', 'application/zip')
  c.header('Content-Disposition', `attachment; filename="anime-${id}.zip"; filename*=UTF-8''${encodeURIComponent(`${name}-整季.zip`).replace(/'/g, '%27')}`)
  c.header('Cache-Control', 'private, no-store')
  c.header('Accept-Ranges', 'none')
  c.header('X-Accel-Buffering', 'no')
}

export async function serveEpisodeArchive(c: Context): Promise<Response> {
  c.header('Cache-Control', 'no-store')
  const id = Number(c.req.param('id'))
  const ticket = await readTicket(c, id)
  if (!ticket) return c.json({ error: '下载链接已过期或无效，请回下载面板重新准备' }, 401)
  const { subject } = downloadSubject(id, ticket.uid, ticket.season)
  if (!subject) return c.json({ error: '没有找到这部作品' }, 404)
  const manual = readManual(id)
  const files = manual.revision === ticket.revision && completeEpisodeFiles(manual, subject.item.eps)
  if (!files) return c.json({ error: '下载链接已更新，请回下载面板重新准备' }, 409)
  const title = subject.item.nameCn || subject.item.name
  if (c.req.raw.method === 'HEAD') {
    archiveHeaders(c, title, id)
    return c.body(null)
  }
  const owner = ticket.uid === undefined ? `guest:${clientIp(c)}` : `user:${ticket.uid}`
  if (active.has(owner) || active.size >= 3) return c.json({ error: '整季打包正在进行，请稍后再开始另一个下载' }, 429)
  active.add(owner)
  const controller = new AbortController()
  const signal = AbortSignal.any([c.req.raw.signal, controller.signal])
  let first: Awaited<ReturnType<typeof openEpisode>>
  try { first = await openEpisode(files[0], signal) }
  catch (error) {
    active.delete(owner)
    console.warn(`[catalog-downloads] ZIP ${id}`, error)
    return c.json({ error: error instanceof Error ? error.message : '无法读取源站文件' }, 502)
  }

  const zip = new ZipFile()
  const output = zip.outputStream as Readable
  output.once('close', () => { active.delete(owner); controller.abort() })
  zip.on('error', error => output.destroy(error))
  const body = Readable.toWeb(output) as ReadableStream<Uint8Array>
  void (async () => {
    let current = first
    for (const file of files) {
      signal.throwIfAborted()
      if (file !== files[0]) current = await openEpisode(file, signal)
      const done = finished(current.stream, { cleanup: true })
      zip.addReadStream(current.stream, `第 ${String(file.episode).padStart(String(files.length).length, '0')} 集.${current.suffix}`,
        { size: current.size, compress: false })
      try { await done } catch (error) { throw episodeError(file.episode, error) }
    }
    zip.end()
  })().catch(error => {
    if (!signal.aborted) console.warn(`[catalog-downloads] ZIP ${id}`, error)
    output.destroy(error instanceof Error ? error : new Error(String(error)))
  })
  archiveHeaders(c, title, id)
  return c.body(body)
}
