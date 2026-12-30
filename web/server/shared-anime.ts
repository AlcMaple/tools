import { coverChange } from './cover-journal'
import { randomUUID } from 'node:crypto'
import type { HonoRequest, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { exactDate } from '../shared/catalog-planning'
import { sniffCoverMime } from '../shared/cover-image'
import { SHARED_ANIME_COVER_MAX_BYTES, SHARED_ANIME_COVER_MAX_MB, isSharedAnimeId, type SharedAnime, type SharedAnimeFields } from '../shared/shared-anime'
import { db } from './db'
import { recordAdminAction } from './admin-audit'
import { searchAnimeTable, type AnimeHit } from './bgm/anime-search'

db.exec(`
  CREATE TABLE IF NOT EXISTS shared_anime (
    bgm_id INTEGER PRIMARY KEY,
    author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    private_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    name_cn TEXT NOT NULL,
    aliases TEXT NOT NULL,
    summary TEXT NOT NULL,
    date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    eps INTEGER,
    tags TEXT NOT NULL,
    score INTEGER NOT NULL DEFAULT 0,
    adult INTEGER NOT NULL,
    title_key TEXT NOT NULL,
    year TEXT NOT NULL,
    revision TEXT NOT NULL,
    UNIQUE(title_key, year),
    UNIQUE(author_id, private_id)
  );
  CREATE TABLE IF NOT EXISTS shared_anime_covers (
    bgm_id INTEGER PRIMARY KEY REFERENCES shared_anime(bgm_id) ON DELETE CASCADE,
    revision TEXT NOT NULL,
    mime TEXT NOT NULL,
    bytes BLOB NOT NULL
  );
`)

export interface SharedAnimeRow {
  bgm_id: number; author_id: number | null; name: string; name_cn: string; aliases: string; summary: string
  date: string; end_date: string; eps: number | null; tags: string; adult: number; revision: string
}

export class SharedAnimeError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 413 = 400, readonly existingId?: number) { super(message) }
}

interface SharedAnimeCover { mime: string; bytes: Buffer }
interface StoredSharedAnimeCover { revision: string; mime: string; bytes: Buffer<ArrayBuffer> | null }
type CoverChange = SharedAnimeCover | null | undefined

const METADATA_MAX_BYTES = 32 * 1024
const coverTooLarge = `封面不能超过 ${SHARED_ANIME_COVER_MAX_MB} MB`
const metadataLimit = bodyLimit({ maxSize: METADATA_MAX_BYTES, onError: c => c.json({ error: '番剧资料太长' }, 413) })
const coverFormLimit = bodyLimit({ maxSize: SHARED_ANIME_COVER_MAX_BYTES + METADATA_MAX_BYTES + 8 * 1024,
  onError: c => c.json({ error: coverTooLarge }, 413) })
const hasCoverForm = (req: HonoRequest): boolean => /^multipart\/form-data(?:;|$)/i.test(req.header('Content-Type') ?? '')

export const sharedAnimeBodyLimit: MiddlewareHandler = (c, next) => (hasCoverForm(c.req) ? coverFormLimit : metadataLimit)(c, next)

const one = db.prepare('SELECT * FROM shared_anime WHERE bgm_id = ?')
const origin = db.prepare('SELECT bgm_id FROM shared_anime WHERE author_id = ? AND private_id = ?')
const duplicate = db.prepare('SELECT bgm_id, adult FROM shared_anime WHERE title_key = ? AND year = ? AND bgm_id <> ?')
const all = db.prepare('SELECT * FROM shared_anime ORDER BY bgm_id DESC')
const publicIds = db.prepare('SELECT bgm_id FROM shared_anime WHERE adult = 0')
const count = db.prepare('SELECT count(*) AS total FROM shared_anime')
const countVisible = db.prepare('SELECT count(*) AS total FROM shared_anime WHERE adult = 0')
const insert = db.prepare(`INSERT INTO shared_anime
  (bgm_id, author_id, private_id, name, name_cn, aliases, summary, date, end_date, eps, tags, adult, title_key, year, revision)
  VALUES (@id, @author, @privateId, @name, @title, @aliases, @summary, @date, @endDate, @episodes, @tags, @adult, @key, @year, @revision)`)
const update = db.prepare(`UPDATE shared_anime SET name = @name, name_cn = @title, aliases = @aliases, summary = @summary,
  date = @date, end_date = @endDate, eps = @episodes, tags = @tags, adult = @adult, title_key = @key, year = @year, revision = @revision
  WHERE bgm_id = @id`)
const bumpReaders = db.prepare(`UPDATE users SET tracks_rev = tracks_rev + 1, tracks_view_rev = tracks_view_rev + 1
  WHERE id IN (SELECT user_id FROM tracks WHERE bgm_id = ?)`)
const coverRevision = db.prepare('SELECT revision FROM shared_anime_covers WHERE bgm_id = ?')
const getCover = db.prepare(`SELECT c.revision, c.mime,
  CASE WHEN '"' || c.revision || '"' <> ? THEN c.bytes END AS bytes FROM shared_anime_covers c
  JOIN shared_anime a ON a.bgm_id = c.bgm_id WHERE c.bgm_id = ? AND (a.adult = 0 OR ? = 1)`)
const upsertCover = db.prepare(`INSERT INTO shared_anime_covers (bgm_id, revision, mime, bytes) VALUES (?, ?, ?, ?)
  ON CONFLICT(bgm_id) DO UPDATE SET revision = excluded.revision, mime = excluded.mime, bytes = excluded.bytes`)
const removeCover = db.prepare('DELETE FROM shared_anime_covers WHERE bgm_id = ?')

let version = 0
export const sharedAnimeVersion = (): number => version
export const sharedAnimeCount = (adult: boolean): number => ((adult ? count : countVisible).get() as { total: number }).total
export const allSharedAnime = (): SharedAnimeRow[] => all.all() as SharedAnimeRow[]
export const findSharedAnime = (id: number): SharedAnimeRow | undefined =>
  isSharedAnimeId(id) ? one.get(id) as SharedAnimeRow | undefined : undefined
export const sharedAnimeForTrack = (uid: number, privateId: number): number | undefined =>
  (origin.get(uid, privateId) as { bgm_id: number } | undefined)?.bgm_id

export function sharedAnimeCoverUrl(id: number): string {
  const row = coverRevision.get(id) as { revision: string } | undefined
  return row ? `/api/catalog/${id}/cover-file?v=${row.revision}` : ''
}

// 封面单独处理也要让旧编辑表单过期，否则发布者可用旧版资料覆盖刚确认的封面
export function writeSharedCoverRecord(id: number, mime: string, replacement?: Uint8Array) {
  const revision = randomUUID()
  if (!db.prepare('UPDATE shared_anime SET revision=? WHERE bgm_id=?').run(revision, id).changes)
    throw new SharedAnimeError('公开条目已移除', 409)
  if (!mime) removeCover.run(id)
  else if (replacement) upsertCover.run(id, revision, mime, replacement)
  else if (!db.prepare('UPDATE shared_anime_covers SET revision=?, mime=? WHERE bgm_id=?').run(revision, mime, id).changes)
    throw new SharedAnimeError('公开封面已移除', 409)
  bumpReaders.run(id)
  version++
}

export function readSharedAnimeCover(id: number, adult: boolean, ifNoneMatch = '', preferWebp = false): StoredSharedAnimeCover | undefined {
  const tag = ifNoneMatch && preferWebp ? ifNoneMatch.replace(/^"([^"]+)-w"$/, '"$1"') : ifNoneMatch
  return getCover.get(tag, id, Number(adult)) as StoredSharedAnimeCover | undefined
}

export function sharedAnimeData(row: SharedAnimeRow): SharedAnime {
  return { id: row.bgm_id, revision: row.revision, title: row.name_cn, originalTitle: row.name,
    aliases: JSON.parse(row.aliases) as string[], summary: row.summary, date: row.date, endDate: row.end_date,
    episodes: row.eps, tags: JSON.parse(row.tags) as string[], cover: sharedAnimeCoverUrl(row.bgm_id) }
}

export function searchSharedAnime(q: string, limit: number, adult: boolean, year = 0, ids?: readonly number[]): AnimeHit[] {
  const selected = ids && new Set(ids)
  const allowed = adult ? ids : (publicIds.all() as { bgm_id: number }[]).map(row => row.bgm_id).filter(id => !selected || selected.has(id))
  if (allowed?.length === 0) return []
  return searchAnimeTable(db, 'shared_anime', q, limit, year, allowed)
}

function readText(value: unknown, max: number, label: string, required = false): string {
  if (value === undefined && !required) return ''
  if (typeof value !== 'string') throw new SharedAnimeError(`${label}格式不正确`)
  const text = value.trim()
  if (required && !text) throw new SharedAnimeError(`请填写${label}`)
  if (text.length > max) throw new SharedAnimeError(`${label}最多 ${max} 字`)
  return text
}

function readList(value: unknown, count: number, max: number, label: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > count) throw new SharedAnimeError(`${label}最多填写 ${count} 项`)
  return [...new Set(value.map(item => readText(item, max, label, true)))]
}

function readSharedFields(input: Record<string, unknown>): SharedAnimeFields {
  const title = readText(input.title, 200, '中文名')
  const originalTitle = readText(input.originalTitle, 200, '作品原名')
  if (!title && !originalTitle) throw new SharedAnimeError('请填写中文名或作品原名')
  const summary = readText(input.summary, 4000, '简介', true)
  const air = readText(input.date, 10, '首播日期')
  const date = /^(?:19|20)\d{2}(?:-(?:0[1-9]|1[0-2]))?$/.test(air) ? air : exactDate(air)
  if (air && !date) throw new SharedAnimeError('首播日期请填年份或有效日期')
  const end = readText(input.endDate, 10, '完结日期')
  const endDate = exactDate(end)
  if (end && (!endDate || (date && endDate < date))) throw new SharedAnimeError('请填写有效且不早于首播的完结日期')
  const episodes = input.episodes ?? null
  if (episodes !== null && (typeof episodes !== 'number' || !Number.isSafeInteger(episodes) || episodes < 1 || episodes > 10_000)) {
    throw new SharedAnimeError('总集数请填 1 到 10000，未知可留空')
  }
  return { title, originalTitle, summary, date, endDate, episodes, aliases: readList(input.aliases, 12, 120, '别名'), tags: readList(input.tags, 12, 20, '公开标签') }
}

export async function readSharedAnimeSubmission(req: HonoRequest, uid: number): Promise<{ fields: SharedAnimeFields; revision: unknown; cover: CoverChange }> {
  let data: unknown
  let file: File | undefined
  if (hasCoverForm(req)) {
    const form = await req.formData().catch(() => { throw new SharedAnimeError('封面上传表单格式不正确') })
    const metadata = form.get('data')
    if (typeof metadata !== 'string' || Buffer.byteLength(metadata) > METADATA_MAX_BYTES) throw new SharedAnimeError('番剧资料格式不正确或太长')
    const covers = form.getAll('cover')
    if (covers.length !== 1 || !(covers[0] instanceof File)) throw new SharedAnimeError('请上传一张封面图片')
    file = covers[0]
    try { data = JSON.parse(metadata) as unknown } catch { throw new SharedAnimeError('番剧资料格式不正确') }
  } else data = await req.json<unknown>().catch(() => null)

  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SharedAnimeError('番剧资料格式不正确')
  const input = data as Record<string, unknown>
  if (input.expectedOwner !== uid) throw new SharedAnimeError('账号已变化，请重新打开编辑', 409)
  const fields = readSharedFields(input)
  const { revision } = input
  if (!file) return { fields, revision, cover: input.removeCover === true ? null : undefined }
  if (input.removeCover === true) throw new SharedAnimeError('请确认是更换还是移除封面')
  if (file.size > SHARED_ANIME_COVER_MAX_BYTES) throw new SharedAnimeError(coverTooLarge, 413)
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  const mime = sniffCoverMime(header)
  if (!mime || header.length < 12) throw new SharedAnimeError('请选择 PNG、JPEG、WebP 或 GIF 图片')
  return { fields, revision, cover: { mime, bytes: Buffer.from(await file.arrayBuffer()) } }
}

function valuesFor(id: number, fields: SharedAnimeFields) {
  const key = (fields.title || fields.originalTitle).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
  const year = fields.date.slice(0, 4)
  const existing = duplicate.get(key, year, id) as { bgm_id: number } | undefined
  if (existing) throw new SharedAnimeError('已有同名且同首播年份的公开条目，可从加番中选用', 409, existing.bgm_id)
  return { ...fields, id, key, year, name: fields.originalTitle, aliases: JSON.stringify(fields.aliases), tags: JSON.stringify(fields.tags),
    adult: Number(fields.tags.some(tag => /^(?:r\s*18|18禁|里番)$/i.test(tag.normalize('NFKC')))), revision: randomUUID() }
}

export function publishSharedAnime(id: number, author: number, privateId: number, fields: SharedAnimeFields, cover: CoverChange): void {
  if (!isSharedAnimeId(id)) throw new SharedAnimeError('作品编号不正确')
  const values = valuesFor(id, fields)
  insert.run({ ...values, author, privateId })
  if (cover) {
    upsertCover.run(id, values.revision, cover.mime, cover.bytes)
    coverChange(0,id,author,'发布公开条目',fields.title || fields.originalTitle,cover.bytes)
  }
  version++
}

export const updateSharedAnime = db.transaction((id: number, uid: number, admin: boolean, revision: unknown, fields: SharedAnimeFields, cover: CoverChange): SharedAnime => {
  const row = findSharedAnime(id)
  if (!row) throw new SharedAnimeError('没有找到这部作品', 404)
  if (row.author_id !== uid && !admin) throw new SharedAnimeError('只有发布者或管理员可以编辑公开资料', 403)
  if (revision !== row.revision) throw new SharedAnimeError('资料已更新，请重新打开编辑', 409)
  const values = valuesFor(id, fields)
  update.run(values)
  // 发布者编辑自己的投稿是用户功能，只有代他人管理公开条目时才进管理日志
  const moderating = admin && row.author_id !== uid
  const title = fields.title || fields.originalTitle
  if (moderating) {
    const changed = [
      row.name_cn !== fields.title && '中文名', row.name !== fields.originalTitle && '作品原名',
      row.aliases !== values.aliases && '别名', row.summary !== fields.summary && '简介',
      row.date !== fields.date && '首播日期', row.end_date !== fields.endDate && '完结日期',
      row.eps !== fields.episodes && '总集数', row.tags !== values.tags && '公开标签',
    ].filter(Boolean)
    if (changed.length) recordAdminAction(uid, 'anime.edit', id, title, changed.join('、'))
  }
  if (cover === null) {
    const removed = removeCover.run(id)
    if (removed.changes) coverChange(0,id,uid,'移除公开封面',title)
    if (moderating && removed.changes) recordAdminAction(uid, 'cover.remove', id, title, '公开条目封面')
  } else if (cover) {
    const hadCover = moderating && !!coverRevision.get(id)
    upsertCover.run(id, values.revision, cover.mime, cover.bytes)
    coverChange(0,id,uid,'保存公开封面',title,cover.bytes)
    if (moderating) recordAdminAction(uid, hadCover ? 'cover.update' : 'cover.upload', id, title, '公开条目封面')
  }
  bumpReaders.run(id)
  version++
  return sharedAnimeData(findSharedAnime(id)!)
})
