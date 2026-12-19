import { openOfflineIndex, isProtectedAnime } from './anime-index'
import { randomUUID } from 'node:crypto'
import { EXTERNAL_WATCH_MAX_EPISODES, externalWatchResolver, externalWatchUrl, type ExternalWatchConfig, type ExternalWatchResult } from '../../shared/external-watch'
import { db } from '../db'
import { changedEpisodes, recordAdminAction } from '../admin-audit'
import { checkPublicSubjectPage } from './subject-page'

db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_external_watch (
    bgm_id INTEGER PRIMARY KEY,
    revision TEXT NOT NULL,
    total INTEGER NOT NULL,
    links TEXT NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0, 1))
  );
  CREATE TABLE IF NOT EXISTS catalog_watch_page_check (
    bgm_id INTEGER PRIMARY KEY REFERENCES catalog_external_watch(bgm_id) ON DELETE CASCADE,
    missing INTEGER NOT NULL,
    warning TEXT NOT NULL,
    checked_at INTEGER NOT NULL
  )
`)

interface Row { revision: string; total: number; links: string; active: number }
const read = db.prepare('SELECT revision, total, links, active FROM catalog_external_watch WHERE bgm_id = ?')
const write = db.prepare(`INSERT INTO catalog_external_watch (bgm_id, revision, total, links, active) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(bgm_id) DO UPDATE SET revision = excluded.revision, total = excluded.total, links = excluded.links, active = excluded.active`)

const watchTotal = db.prepare<[number], { total: number }>('SELECT total FROM catalog_external_watch WHERE bgm_id = ?')
const checkedPage = db.prepare<[number], { missing: number; warning: string; checked_at: number }>('SELECT missing, warning, checked_at FROM catalog_watch_page_check WHERE bgm_id = ?')
const storeCheck = db.prepare('INSERT OR REPLACE INTO catalog_watch_page_check (bgm_id, missing, warning, checked_at) VALUES (?, ?, ?, ?)')
const confirmedTotals = db.prepare<[], { bgm_id: number; total: number }>(`SELECT bgm_id, total FROM catalog_external_watch JOIN catalog_watch_page_check USING (bgm_id) WHERE missing = 1`)
const pendingChecks = new Map<number, Promise<{ missing: boolean; warning: string }>>()
let totals: ReadonlyMap<number, number> | undefined

let totalsIndex: ReturnType<typeof openOfflineIndex> = null
export function externalEpisodeTotals(): ReadonlyMap<number, number> {
  const current = openOfflineIndex()
  if (current !== totalsIndex) {
    totals = undefined
    totalsIndex = current
  }
  return totals ??= new Map(confirmedTotals.all().map(row => [row.bgm_id, row.total]))
}

export async function reconcileWatchEpisodes(id: number, indexed: number | undefined, saving = false): Promise<Pick<ExternalWatchResult, 'catalogEpisodes' | 'episodeWarning'>> {
  if (indexed === undefined) return {}
  const row = watchTotal.get(id)
  if (!row || row.total === indexed) return { catalogEpisodes: indexed }
  const cached = checkedPage.get(id)
  if (isProtectedAnime(id)) return { catalogEpisodes: cached?.missing ? row.total : indexed }
  const age = cached ? Date.now() - cached.checked_at : Infinity
  // 读详情按天复用核验；保存时重新核对。上游失败后留出冷却时间，浏览或连点保存都不会立即重试
  if (cached && (cached.warning ? age < 15 * 60_000 : !saving && age < 86_400_000)) {
    return { catalogEpisodes: cached.missing ? row.total : indexed, episodeWarning: cached.warning }
  }
  let check = pendingChecks.get(id)
  if (!check) {
    check = checkPublicSubjectPage(id).then(result => {
      if (isProtectedAnime(id)) return {missing:!!cached?.missing,warning:cached?.warning ?? ''}
      storeCheck.run(id, Number(result.missing), result.warning, Date.now())
      if (totals && totals.has(id) !== result.missing) totals = undefined
      return result
    }).finally(() => pendingChecks.delete(id))
    pendingChecks.set(id, check)
  }
  const result = await check
  return { catalogEpisodes: result.missing ? watchTotal.get(id)?.total ?? indexed : indexed, episodeWarning: result.warning }
}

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

export function officialDownloadPages(id: number) {
  const row = read.get(id) as Row | undefined
  const pages: Record<string, string> = {}
  if (!row?.active) return undefined
  for (const [episode, value] of Object.entries(JSON.parse(row.links) as Record<string, string>)) {
    if (!/^[1-9]\d*$/.test(episode) || Number(episode) > row.total) continue
    // 空串代表管理员明确留空，不是可解析的播放地址
    if (value === '') continue
    const url = new URL(value)
    const v = url.searchParams.get('v')
    if (url.origin === 'https://hanime1.me' && !url.username && !url.password && url.pathname === '/watch'
      && v && /^[1-9]\d*$/.test(v) && url.searchParams.getAll('v').length === 1) {
      pages[episode] = 'https://hanime1.me/download?v=' + v
    }
  }
  return Object.keys(pages).length ? { downloadPages: pages, watchTotal: row.total } : undefined
}

export function resolveExternalWatch(id: number, episode: number): string | null {
  const row = read.get(id) as Row | undefined
  if (!row?.active || episode > row.total) return null
  return externalWatchResolver(JSON.parse(row.links) as Record<string, string>)(episode)?.url ?? null
}

export function saveExternalWatch(id: number, input: unknown, actor: number, title: string, defaultTotal: number): ExternalWatchConfig {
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
    const previous = readExternalWatch(id, defaultTotal)
    if (previous.revision !== value.revision) throw new ExternalWatchError('链接已被其他管理员修改，请重新打开编辑', 409)
    const revision = randomUUID()
    write.run(id, revision, total, JSON.stringify(links), Object.values(links).some(Boolean) ? 1 : 0)
    const episodes = changedEpisodes(previous.links, links)
    if (episodes || previous.total !== total) {
      const cleared = !Object.values(links).some(Boolean) && Object.values(previous.links).some(Boolean)
      const detail = [episodes, previous.total !== total && `总集数：${previous.total} → ${total}`].filter(Boolean).join('；')
      recordAdminAction(actor, cleared ? 'watch.clear' : 'watch.set', id, title, detail)
    }
    if (!previous.revision || previous.total !== total) {
      // 新的外链集数要等本次核验完成才能对目录可见
      db.prepare('DELETE FROM catalog_watch_page_check WHERE bgm_id = ? AND missing = 1').run(id)
      if (totals?.has(id)) totals = undefined
    }
    return { revision, total, links }
  })()
}
