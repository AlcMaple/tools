import { useEffect, useSyncExternalStore } from 'react'
import { auth, useAuth } from './auth'
import { fetchApi } from './request'
import type { ExternalWatchConfig, ExternalWatchResult } from '../shared/external-watch'

type Phase = 'idle' | 'loading' | 'ready' | 'error'
interface Snapshot { uid: number | null; phase: Phase; ids: ReadonlySet<number>; error: string; checkedAt: number }
const emptyIds: ReadonlySet<number> = new Set()
const empty: Snapshot = { uid: null, phase: 'idle', ids: emptyIds, error: '', checkedAt: 0 }
let snapshot = empty
let requestVersion = 0
let listening = false
const listeners = new Set<() => void>()
const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => listeners.delete(listener) }
const getSnapshot = (): Snapshot => snapshot
const getServerSnapshot = (): Snapshot => empty
const publish = (next: Snapshot): void => { snapshot = next; for (const listener of listeners) listener() }

function load(uid: number, force = false): void {
  if (snapshot.uid === uid && (snapshot.phase === 'loading' || (!force && snapshot.phase !== 'idle'))) return
  const version = ++requestVersion
  publish({ uid, phase: 'loading', ids: snapshot.uid === uid ? snapshot.ids : emptyIds, error: '', checkedAt: 0 })
  void fetchApi('/api/catalog/external-watch', {}, 10_000).then(async response => {
    const body = await response.json().catch(() => null) as { ids?: unknown; error?: string } | null
    if (!response.ok) throw new Error(body?.error || `读取观看链接失败（HTTP ${response.status}）`)
    if (!Array.isArray(body?.ids) || body.ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('观看链接数据格式不正确')
    if (version === requestVersion && auth.user?.id === uid) publish({ uid, phase: 'ready', ids: new Set(body.ids as number[]), error: '', checkedAt: Date.now() })
  }).catch((error: unknown) => {
    if (version === requestVersion && auth.user?.id === uid) publish({ uid, phase: 'error', ids: emptyIds, error: error instanceof Error ? error.message : '读取观看链接失败', checkedAt: 0 })
  })
}

export function useExternalWatch(): { phase: Phase; ids: ReadonlySet<number>; error: string; retry: () => void } {
  const { user } = useAuth()
  const state = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
  const uid = user?.id ?? null
  useEffect(() => {
    if (!uid) {
      if (snapshot.uid !== null) { requestVersion++; publish(empty) }
      return
    }
    load(uid)
    if (!listening) {
      listening = true
      window.addEventListener('focus', () => {
        if (auth.user && snapshot.uid === auth.user.id && snapshot.phase === 'ready' && Date.now() - snapshot.checkedAt > 30_000) load(auth.user.id, true)
      })
    }
  }, [uid])
  if (!uid) return { phase: 'ready', ids: emptyIds, error: '', retry: () => {} }
  if (state.uid !== uid || state.phase === 'idle') return { phase: 'loading', ids: emptyIds, error: '', retry: () => load(uid, true) }
  return { phase: state.phase, ids: state.ids, error: state.error, retry: () => load(uid, true) }
}

export function updateExternalWatchId(id: number, active: boolean): void {
  const uid = auth.user?.id
  if (!uid) return
  if (snapshot.uid !== uid || snapshot.phase !== 'ready') {
    requestVersion++
    publish({ uid, phase: 'idle', ids: emptyIds, error: '', checkedAt: 0 })
    load(uid, true)
    return
  }
  const ids = new Set(snapshot.ids)
  if (active) ids.add(id)
  else ids.delete(id)
  publish({ ...snapshot, ids, checkedAt: Date.now() })
}

export function externalWatchHref(id: number, episode: number | 'current'): string {
  return `/api/catalog/${id}/external-watch/${episode}`
}

export const CATALOG_EPISODES_EVENT = 'maple:catalog-episodes'
export function publishCatalogEpisodes(id: number, eps: number): void {
  window.dispatchEvent(new CustomEvent(CATALOG_EPISODES_EVENT, { detail: { id, eps } }))
}

export class ExternalWatchConflict extends Error {}

async function configRequest(id: number, init: RequestInit, season?: string): Promise<ExternalWatchResult> {
  const query = season ? `?season=${encodeURIComponent(season)}` : ''
  const response = await fetchApi(`/api/catalog/${id}/external-watch${query}`, init, 15_000)
  const body = await response.json().catch(() => null) as (ExternalWatchResult & { error?: string }) | null
  if (response.status === 409) throw new ExternalWatchConflict(body?.error || '链接已被其他管理员修改')
  if (!response.ok) throw new Error(body?.error || `观看链接请求失败（HTTP ${response.status}）`)
  if (!body || typeof body.revision !== 'string' || !Number.isSafeInteger(body.total) || !body.links || typeof body.links !== 'object' || Array.isArray(body.links)) throw new Error('观看链接数据格式不正确')
  if (typeof body.catalogEpisodes === 'number') publishCatalogEpisodes(id, body.catalogEpisodes)
  return body
}

export function fetchExternalWatch(id: number, signal: AbortSignal, season?: string): Promise<ExternalWatchResult> {
  return configRequest(id, { signal }, season)
}

export async function saveExternalWatch(id: number, { total, revision, links }: ExternalWatchConfig, season?: string): Promise<ExternalWatchResult> {
  const saved = await configRequest(id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ total, revision, links }) }, season)
  updateExternalWatchId(id, Object.values(saved.links).some(Boolean))
  return saved
}
