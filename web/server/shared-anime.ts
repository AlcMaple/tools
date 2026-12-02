import { randomUUID } from 'node:crypto'
import { exactDate } from '../shared/catalog-planning'
import { isSharedAnimeId, type SharedAnime, type SharedAnimeFields } from '../shared/shared-anime'
import { db } from './db'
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
`)

export interface SharedAnimeRow {
  bgm_id: number; author_id: number | null; name: string; name_cn: string; aliases: string; summary: string
  date: string; end_date: string; eps: number | null; tags: string; adult: number; revision: string
}

export class SharedAnimeError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400, readonly existingId?: number) { super(message) }
}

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

let version = 0
export const sharedAnimeVersion = (): number => version
export const sharedAnimeCount = (adult: boolean): number => ((adult ? count : countVisible).get() as { total: number }).total
export const allSharedAnime = (): SharedAnimeRow[] => all.all() as SharedAnimeRow[]
export const findSharedAnime = (id: number): SharedAnimeRow | undefined =>
  isSharedAnimeId(id) ? one.get(id) as SharedAnimeRow | undefined : undefined
export const sharedAnimeForTrack = (uid: number, privateId: number): number | undefined =>
  (origin.get(uid, privateId) as { bgm_id: number } | undefined)?.bgm_id

export function sharedAnimeData(row: SharedAnimeRow): SharedAnime {
  return { id: row.bgm_id, revision: row.revision, title: row.name_cn, originalTitle: row.name,
    aliases: JSON.parse(row.aliases) as string[], summary: row.summary, date: row.date, endDate: row.end_date,
    episodes: row.eps, tags: JSON.parse(row.tags) as string[] }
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

export function readSharedFields(input: Record<string, unknown>): SharedAnimeFields {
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

function valuesFor(id: number, fields: SharedAnimeFields) {
  const key = (fields.title || fields.originalTitle).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
  const year = fields.date.slice(0, 4)
  const existing = duplicate.get(key, year, id) as { bgm_id: number } | undefined
  if (existing) throw new SharedAnimeError('已有同名且同首播年份的公开条目，可从加番中选用', 409, existing.bgm_id)
  return { ...fields, id, key, year, name: fields.originalTitle, aliases: JSON.stringify(fields.aliases), tags: JSON.stringify(fields.tags),
    adult: Number(fields.tags.some(tag => /^(?:r\s*18|18禁|里番)$/i.test(tag.normalize('NFKC')))), revision: randomUUID() }
}

export function publishSharedAnime(id: number, author: number, privateId: number, fields: SharedAnimeFields): void {
  if (!isSharedAnimeId(id)) throw new SharedAnimeError('作品编号不正确')
  insert.run({ ...valuesFor(id, fields), author, privateId })
  version++
}

export const updateSharedAnime = db.transaction((id: number, uid: number, admin: boolean, revision: unknown, fields: SharedAnimeFields): SharedAnime => {
  const row = findSharedAnime(id)
  if (!row) throw new SharedAnimeError('没有找到这部作品', 404)
  if (row.author_id !== uid && !admin) throw new SharedAnimeError('只有发布者或管理员可以编辑公开资料', 403)
  if (revision !== row.revision) throw new SharedAnimeError('资料已更新，请重新打开编辑', 409)
  update.run(valuesFor(id, fields))
  bumpReaders.run(id)
  version++
  return sharedAnimeData(findSharedAnime(id)!)
})
