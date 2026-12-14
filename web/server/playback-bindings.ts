import { db } from './db'
import { bindingsFor as sharedGirigiriBindings, getBinding as sharedGirigiriBinding } from './girigiri/bindings'
import { bindingsFor as sharedXifanBindings, getBinding as sharedXifanBinding } from './xifan/bindings'
import {
  PLAYBACK_SOURCES, playbackBindingId, playbackBindingKey, playbackEpisodeOffset, readDesktopPlaybackBinding,
  type PlaybackBinding, type PlaybackBindingEntry, type PlaybackSource,
} from '../shared/playback-binding'

interface AccountBindingRow {
  bgm_id: number
  source: PlaybackSource
  source_id: string | null
  source_name: string
  ep_offset: number
}
interface BindingTrack { bgm_id: number; extra: string }

const personalOne = db.prepare('SELECT * FROM account_playback_bindings WHERE user_id = ? AND bgm_id = ? AND source = ?')
const personalAll = db.prepare('SELECT * FROM account_playback_bindings WHERE user_id = ? ORDER BY bgm_id, source')
const trackExtra = db.prepare('SELECT extra FROM tracks WHERE user_id = ? AND bgm_id = ?')
const accountTracks = db.prepare('SELECT bgm_id, extra FROM tracks WHERE user_id = ?')
const update = db.prepare(`
  INSERT INTO account_playback_bindings (user_id, bgm_id, source, source_id, source_name, ep_offset)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, bgm_id, source) DO UPDATE SET source_id = excluded.source_id,
    source_name = excluded.source_name, ep_offset = excluded.ep_offset
  WHERE source_id IS NOT excluded.source_id OR source_name != excluded.source_name OR ep_offset != excluded.ep_offset
`)
const bumpRev = db.prepare('UPDATE users SET playback_rev = playback_rev + 1 WHERE id = ?')
const syncRev = db.prepare('SELECT tracks_rev + playback_rev AS rev FROM users WHERE id = ?')

export function playbackSyncRevision(uid: number): number {
  return (syncRev.get(uid) as { rev: number } | undefined)?.rev ?? 0
}

export const writePlaybackBindings = db.transaction((uid: number, entries: readonly PlaybackBindingEntry[]): void => {
  let changed = 0
  for (const { bgmId, source, binding } of entries) {
    changed += update.run(uid, bgmId, source, binding?.id ?? null, binding?.name ?? '', binding?.epOffset ?? 0).changes
  }
  if (changed) bumpRev.run(uid)
})

function asBinding(source: PlaybackSource, id: string, name: string, epOffset: number): PlaybackBinding | null {
  const validId = playbackBindingId(source, id)
  return validId ? { id: validId, name: name.slice(0, 200), epOffset: playbackEpisodeOffset(epOffset) ?? 0 } : null
}

function fromPersonal(row: AccountBindingRow): PlaybackBinding | null {
  return row.source_id === null ? null : asBinding(row.source, row.source_id, row.source_name, row.ep_offset)
}

function oldBindings(extra: string | undefined): unknown[] {
  if (!extra) return []
  try {
    const value = JSON.parse(extra)?.bindings
    return Array.isArray(value) ? value : []
  } catch { return [] }
}

function fromLegacy(source: PlaybackSource, bindings: unknown[]): PlaybackBinding | null {
  for (const raw of bindings) {
    const binding = readDesktopPlaybackBinding(source, raw)
    if (binding) return binding
  }
  return null
}

export function playbackBindingFor(uid: number | undefined, bgmId: number, source: PlaybackSource): PlaybackBinding | null {
  if (uid !== undefined) {
    // 明确移除也要占住这格，否则旧备份或共享默认值会在下次读取时复活。
    const personal = personalOne.get(uid, bgmId, source) as AccountBindingRow | undefined
    if (personal) return fromPersonal(personal)
    const extra = trackExtra.get(uid, bgmId) as { extra: string } | undefined
    const legacy = fromLegacy(source, oldBindings(extra?.extra))
    if (legacy) return legacy
  }
  if (source === 'xifan') {
    const shared = sharedXifanBinding(bgmId)
    return shared && asBinding(source, String(shared.xifanId), shared.xifanName, shared.epOffset)
  }
  const shared = sharedGirigiriBinding(bgmId)
  return shared && asBinding(source, shared.girigiriId, shared.girigiriName, shared.epOffset)
}

export function personalPlaybackBindings(uid: number): PlaybackBindingEntry[] {
  return (personalAll.all(uid) as AccountBindingRow[]).map(row => ({
    bgmId: row.bgm_id, source: row.source, binding: fromPersonal(row),
  }))
}

export function playbackBindingsForUser(uid: number, tracks = accountTracks.all(uid) as BindingTrack[]): PlaybackBindingEntry[] {
  const entries = new Map(personalPlaybackBindings(uid).map(entry => [playbackBindingKey(entry.bgmId, entry.source), entry]))
  const tracked = tracks.filter(row => row.bgm_id > 0)
  const ids = tracked.map(row => row.bgm_id)
  const xifan = sharedXifanBindings(ids)
  const girigiri = sharedGirigiriBindings(ids)
  for (const row of tracked) {
    const bgmId = row.bgm_id
    const legacy = oldBindings(row.extra)
    const x = xifan[bgmId]
    const g = girigiri[bgmId]
    const fallback = {
      xifan: x ? asBinding('xifan', String(x.xifanId), x.xifanName, x.epOffset) : null,
      girigiri: g ? asBinding('girigiri', g.girigiriId, g.girigiriName, g.epOffset) : null,
    }
    for (const source of PLAYBACK_SOURCES) {
      const key = playbackBindingKey(bgmId, source)
      if (entries.has(key)) continue
      const binding = fromLegacy(source, legacy) ?? fallback[source]
      if (binding) entries.set(key, { bgmId, source, binding })
    }
  }
  return [...entries.values()]
}
