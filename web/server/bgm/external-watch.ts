import { randomUUID } from 'node:crypto'
import { EXTERNAL_WATCH_MAX_EPISODES, externalWatchResolver, externalWatchUrl, type ExternalWatchConfig } from '../../shared/external-watch'
import { db } from '../db'

db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_external_watch (
    bgm_id INTEGER PRIMARY KEY,
    revision TEXT NOT NULL,
    total INTEGER NOT NULL,
    links TEXT NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0, 1))
  )
`)

interface Row { revision: string; total: number; links: string; active: number }
const read = db.prepare('SELECT revision, total, links, active FROM catalog_external_watch WHERE bgm_id = ?')
const write = db.prepare(`INSERT INTO catalog_external_watch (bgm_id, revision, total, links, active) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(bgm_id) DO UPDATE SET revision = excluded.revision, total = excluded.total, links = excluded.links, active = excluded.active`)

export class ExternalWatchError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) { super(message) }
}

export function readExternalWatch(id: number, defaultTotal = 12): ExternalWatchConfig {
  const row = read.get(id) as Row | undefined
  if (!row) return { revision: '', total: Math.max(1, Math.min(EXTERNAL_WATCH_MAX_EPISODES, defaultTotal || 12)), links: {} }
  return { revision: row.revision, total: row.total, links: JSON.parse(row.links) as Record<string, string> }
}

export function configuredExternalWatchIds(): number[] {
  return (db.prepare('SELECT bgm_id FROM catalog_external_watch WHERE active = 1 ORDER BY bgm_id').all() as { bgm_id: number }[]).map(row => row.bgm_id)
}

export function resolveExternalWatch(id: number, episode: number): { url: string | null; alternatives: number[] } {
  const row = read.get(id) as Row | undefined
  if (!row?.active) return { url: null, alternatives: [] }
  const links = JSON.parse(row.links) as Record<string, string>
  const url = episode <= row.total ? externalWatchResolver(links)(episode)?.url ?? null : null
  if (url) return { url, alternatives: [] }

  const episodes = Object.entries(links)
    .filter(([, link]) => link)
    .map(([key]) => Number(key))
    .filter(n => Number.isSafeInteger(n) && n > 0 && n <= row.total)
    .sort((a, b) => a - b)
  const alternatives = [episodes.findLast(n => n < episode), episodes.find(n => n > episode)]
    .filter(n => n !== undefined)
  return { url: null, alternatives }
}

export function saveExternalWatch(id: number, input: unknown): ExternalWatchConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ExternalWatchError('链接格式不正确')
  const value = input as Record<string, unknown>
  if (typeof value.revision !== 'string' || value.revision.length > 64 || typeof value.total !== 'number'
    || !Number.isSafeInteger(value.total) || value.total < 1 || value.total > EXTERNAL_WATCH_MAX_EPISODES) {
    throw new ExternalWatchError(`集数须在 1–${EXTERNAL_WATCH_MAX_EPISODES} 之间`)
  }
  if (!value.links || typeof value.links !== 'object' || Array.isArray(value.links)) throw new ExternalWatchError('链接格式不正确')
  const total = value.total
  const links: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value.links)) {
    const episode = Number(key)
    if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(episode) || episode > total) throw new ExternalWatchError('已填写的集数超出总集数')
    if (typeof raw !== 'string') throw new ExternalWatchError(`第 ${key} 集的链接格式不正确`)
    const url = raw.trim() ? externalWatchUrl(raw) : ''
    if (raw.trim() && !url) throw new ExternalWatchError(`第 ${key} 集请填写完整的 HTTP 或 HTTPS 链接`)
    links[key] = url
  }
  return db.transaction(() => {
    const previous = read.get(id) as Row | undefined
    if ((previous?.revision ?? '') !== value.revision) throw new ExternalWatchError('链接已被其他管理员修改，请重新打开编辑', 409)
    const revision = randomUUID()
    write.run(id, revision, total, JSON.stringify(links), Object.values(links).some(Boolean) ? 1 : 0)
    return { revision, total, links }
  })()
}
