import type { PlaybackBindingEntry } from './playback-binding'

export const DESKTOP_COLLECTIONS = ['recommendations', 'bindings', 'homework', 'jjc', 'pjjc', 'classic', 'log', 'miaoyu', 'imports'] as const
export type DesktopCollection = typeof DESKTOP_COLLECTIONS[number]
export type LibraryCollection = 'tracks' | DesktopCollection
export type LibraryRow = Record<string, unknown>
export type Library = Partial<Record<LibraryCollection, Record<string, LibraryRow>>>
export type LibraryTombstones = Partial<Record<LibraryCollection, string[]>>

export const desktopLocalKeys = {
  tracks: 'maple-anime-tracks-v1', recommendations: 'maple-anime-recommendations-v1',
  homework: 'maple-homework-data-v2', jjc: 'maple-jjc-data-v1', pjjc: 'maple-pjjc-data-v1',
  classic: 'maple-classic-data-v1', log: 'maple-log-data-v1', miaoyu: 'maple-miaoyu-data-v1',
} as const

export interface LibraryConflict {
  collection: LibraryCollection
  id: string
  field: string | null
  local: unknown
  remote: unknown
}

export interface PrivateLibraryChange {
  collection: DesktopCollection
  id: string
  value: LibraryRow | null
}

export type DesktopDataEnvironment = 'production' | 'development'

export interface DesktopCredentials {
  username: string
  password: string
  origin?: string
}

export interface DesktopRegistration extends DesktopCredentials {
  confirm: string
}

export interface DesktopAccountScope {
  accountId: number
  origin: string
}

export interface DesktopAccount extends DesktopAccountScope {
  loggedIn: boolean
  expired: boolean
  username: string
  environment: DesktopDataEnvironment
  legacyOrigin: string
}

export interface DesktopLibrarySnapshot {
  accountId: number
  origin: string
  username: string
  rev: number
  viewRev: number
  data: unknown[]
  playbackBindings: PlaybackBindingEntry[]
  privateData: Library
  tombstones: LibraryTombstones
  images: string[]
  enabled: boolean
  desktopCoverChanges?: boolean
}

export interface DesktopLibraryBatch {
  accountId: number
  baseRev: number
  batchId: string
  data: LibraryRow[]
  deletedIds: number[]
  playbackChanges: PlaybackBindingEntry[]
  privateChanges: PrivateLibraryChange[]
}

export interface DesktopLibraryJournal {
  initialized: boolean
  base: Library
  working: Library
  conflicts: LibraryConflict[]
  legacyCovers?: Record<string, string>
  batch?: { request: DesktopLibraryBatch; expected: Library; before: Library }
}

export const DESKTOP_IMAGE_NAME = /^[a-f0-9]{40}\.(?:png|jpe?g|webp|gif|avif)$/
export const DESKTOP_IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const DESKTOP_BATCH_MAX_BYTES = 20 * 1024 * 1024
export const desktopKey = /^[a-z0-9-][a-z0-9_.:-]{0,127}$/i

export function asLibraryRow(value: unknown): LibraryRow | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as LibraryRow : undefined
}

export function libraryEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => libraryEqual(value, b[index]))
  }
  const left = asLibraryRow(a)
  const right = asLibraryRow(b)
  if (!left || !right) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && libraryEqual(left[key], right[key]))
}

export function libraryModifiedAt(row: LibraryRow | undefined): number {
  const value = row?.updatedAt
  const time = typeof value === 'number' ? value
    : typeof value === 'string' && value.includes('T') ? Date.parse(value) : 0
  return Number.isFinite(time) && time > 0 && time <= Date.now() + 5 * 60_000 ? time : 0
}

const emptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0
const archiveLists = new Set(['notes', 'userTags', 'items', 'comments', 'images'])

function mergeRecordList(before: unknown, here: unknown, there: unknown): LibraryRow[] | undefined {
  const index = (value: unknown): Map<string | number, LibraryRow> | undefined => {
    if (!Array.isArray(value)) return undefined
    const rows = new Map<string | number, LibraryRow>()
    for (const item of value) {
      const row = asLibraryRow(item)
      const id = row?.id
      if (!row || (typeof id !== 'string' && typeof id !== 'number') || rows.has(id)) return undefined
      rows.set(id, row)
    }
    return rows
  }
  const prior = index(before)
  const local = index(here)
  const remote = index(there)
  if (!prior || !local || !remote) return undefined
  const merged: LibraryRow[] = []
  for (const id of new Set([...remote.keys(), ...local.keys()])) {
    const a = local.get(id)
    const b = remote.get(id)
    if (libraryEqual(a, b) || libraryEqual(a, prior.get(id))) { if (b) merged.push(b); continue }
    if (libraryEqual(b, prior.get(id))) { if (a) merged.push(a); continue }
    if (!a || !b) continue
    const at = libraryModifiedAt(a)
    const bt = libraryModifiedAt(b)
    if (!at || !bt || at === bt) return undefined
    merged.push(at > bt ? a : b)
  }
  return merged
}

export function mergeLibrary(
  base: Library, local: Library, remote: Library, tombstones: LibraryTombstones,
  migration = false,
): { view: Library; conflicts: LibraryConflict[] } {
  const view: Library = {}
  const conflicts: LibraryConflict[] = []
  for (const collection of ['tracks', ...DESKTOP_COLLECTIONS] as const) {
    const before = base[collection] ?? {}
    const here = local[collection] ?? {}
    const there = remote[collection] ?? {}
    const removed = new Set(tombstones[collection] ?? [])
    const merged: Record<string, LibraryRow> = Object.create(null)
    for (const id of new Set([...Object.keys(there), ...Object.keys(here), ...Object.keys(before)])) {
      const prior = before[id]
      const localValue = here[id]
      const remoteValue = there[id]
      const conflict = (field: string | null, local: unknown, remote: unknown): void => {
        conflicts.push({ collection, id, field, local: local ?? null, remote: remote ?? null })
      }
      const localTime = libraryModifiedAt(localValue)
      const remoteTime = libraryModifiedAt(remoteValue)
      const localIsNewer = localTime > 0 && remoteTime > 0 && localTime > remoteTime
      if (libraryEqual(localValue, remoteValue)) {
        if (remoteValue) merged[id] = remoteValue
      } else if (!remoteValue && removed.has(id) && localValue && (prior || migration)) {
        if (!migration && !libraryEqual(localValue, prior)) conflict(null, localValue, null)
      } else if (libraryEqual(prior, localValue) || (migration && !localValue)) {
        if (remoteValue) merged[id] = remoteValue
      } else if (!migration && libraryEqual(prior, remoteValue)) {
        if (localValue) merged[id] = localValue
      } else if (!localValue || !remoteValue) {
        if (!prior && localValue) merged[id] = localValue
        else {
          conflict(null, localValue, remoteValue)
          if (remoteValue) merged[id] = remoteValue
        }
      } else {
        const row: LibraryRow = Object.create(null)
        for (const field of new Set([...Object.keys(remoteValue), ...Object.keys(localValue)])) {
          const a = localValue[field]
          const b = remoteValue[field]
          const previous = prior?.[field]
          let value = b
          const recordList = !migration && (field === 'comments' || field === 'attacks' || field === 'teams')
            ? mergeRecordList(previous, a, b) : undefined
          if (recordList) value = recordList
          else if (libraryEqual(a, b) || (!migration && libraryEqual(a, previous))) value = b
          else if (!migration && libraryEqual(b, previous)) value = a
          else if (field === 'updatedAt') value = localTime > remoteTime ? a : b ?? a
          else if (field === 'createdAt' || migration && field === 'startedAt') value = b ?? a
          else if (migration && a === undefined) value = b
          else if (migration && b === undefined) value = a
          else if (migration && archiveLists.has(field) && emptyList(a)) value = b
          else if (migration && archiveLists.has(field) && emptyList(b)) value = a
          else if (localIsNewer) value = a
          else if (!localTime || !remoteTime || localTime === remoteTime) conflict(field, a, b)
          if (value !== undefined) row[field] = value
        }
        merged[id] = row
      }
    }
    view[collection] = merged
  }
  return { view, conflicts }
}

export function privateLibraryChanges(before: Library, next: Library): PrivateLibraryChange[] {
  return DESKTOP_COLLECTIONS.flatMap(collection => {
    const old = before[collection] ?? {}
    const fresh = next[collection] ?? {}
    return [...new Set([...Object.keys(old), ...Object.keys(fresh)])]
      .filter(id => !libraryEqual(old[id], fresh[id]))
      .map(id => ({ collection, id, value: fresh[id] ?? null }))
  })
}
