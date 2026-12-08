import {
  asLibraryRow, DESKTOP_COLLECTIONS, DESKTOP_IMAGE_NAME, desktopKey, libraryEqual, privateLibraryChanges,
  type DesktopLibraryBatch, type DesktopLibrarySnapshot, type Library, type LibraryRow,
} from '../../../../web/shared/desktop-library'
import {
  desktopPlaybackSource, PLAYBACK_SOURCES, readDesktopPlaybackBinding, playbackBindingUrl,
  type PlaybackBinding, type PlaybackBindingEntry,
} from '../../../../web/shared/playback-binding'
import { normalizeTracks, type AnimeBinding, type AnimeTrack } from './animeTrackStore'
import { normalizeRecommendations } from './recommendationStore'
import { fromWebSyncTracks, webTrackChanges, webTrackSyncFingerprint } from '../utils/webTrackSync'
import { normalizeClassic, normalizeHomework, normalizeLog, normalizePjjc, type ClassicGroup, type DefenseGroup } from '../pages/homework/shared'

export const legacyKeys = {
  tracks: 'maple-anime-tracks-v1', recommendations: 'maple-anime-recommendations-v1',
  homework: 'maple-homework-data-v2', jjc: 'maple-jjc-data-v1', pjjc: 'maple-pjjc-data-v1',
  classic: 'maple-classic-data-v1', log: 'maple-log-data-v1', miaoyu: 'maple-miaoyu-data-v1',
} as const

export type PageCollection = 'homework' | 'jjc' | 'pjjc' | 'classic' | 'log' | 'miaoyu'

export function rowsOf(items: readonly object[]): Record<string, LibraryRow> {
  const rows: Record<string, LibraryRow> = Object.create(null)
  for (const value of items) {
    const row = value as LibraryRow
    const id = String(row.id ?? row.bgmId)
    if (!desktopKey.test(id)) throw new Error('旧记录含有无效编号，原始记录已保留')
    if (rows[id] && !libraryEqual(rows[id], row)) throw new Error(`旧数据中有重复编号：${id}`)
    rows[id] = Object.fromEntries(Object.entries(row).filter(([, field]) => field !== undefined))
  }
  return rows
}

export function pageRows(collection: PageCollection, raw: unknown): Record<string, LibraryRow> {
  const input = Array.isArray(raw) ? raw : []
  switch (collection) {
    case 'homework':
    case 'jjc': return rowsOf(normalizeHomework(input as DefenseGroup[]))
    case 'pjjc': return rowsOf(normalizePjjc(input))
    case 'classic': return rowsOf(normalizeClassic(input as ClassicGroup[]))
    case 'log': return rowsOf(normalizeLog(input))
    case 'miaoyu': return rowsOf(input.flatMap((entry, index) => {
      const post = asLibraryRow(entry)
      return post ? [{ ...post, id: typeof post.id === 'string' ? post.id : `legacy-${index}` }] : []
    }))
  }
}

function otherBinding(binding: AnimeBinding): AnimeBinding | null {
  const { webAccount: _owner, ...value } = binding
  for (const link of [value.sourceKey, value.sourceUrl]) {
    if (!link || !/^[a-z][a-z0-9+.\-]*:/i.test(link)) continue
    try {
      const parsed = new URL(link)
      if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return null
    } catch { return null }
  }
  return value
}

export function trackRows(tracks: AnimeTrack[]): Pick<Library, 'tracks' | 'bindings'> {
  const extras: LibraryRow[] = []
  const values = tracks.map(track => {
    const { bindings, ...fields } = track
    const shared: Partial<Record<typeof PLAYBACK_SOURCES[number], PlaybackBinding>> = {}
    const active = new Set<AnimeBinding>()
    for (const source of PLAYBACK_SOURCES) {
      const candidates = bindings.filter(binding => binding.source === desktopPlaybackSource[source])
      const slot = candidates.find(binding => !binding.webAccount) ?? candidates[0]
      const parsed = readDesktopPlaybackBinding(source, slot)
      if (!parsed || !slot) continue
      shared[source] = parsed
      active.add(slot)
    }
    const items = bindings.filter(binding => !active.has(binding)).flatMap(binding => otherBinding(binding) ?? [])
    if (items.length) extras.push({ id: String(track.bgmId), items })
    return { ...fields, ...shared, ...(fields.cover?.startsWith('archivist:') ? { cover: undefined } : {}) }
  })
  return { tracks: rowsOf(values), bindings: rowsOf(extras) }
}

export function trackList(data: Library, origin: string): AnimeTrack[] {
  const rows = Object.values(data.tracks ?? {}).sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')))
  return normalizeTracks(rows.map(row => {
    const items = data.bindings?.[String(row.bgmId)]?.items
    const bindings = Array.isArray(items) ? [...items] : []
    for (const source of [...PLAYBACK_SOURCES].reverse()) {
      const binding = row[source] as PlaybackBinding | undefined
      if (!binding) continue
      const url = playbackBindingUrl(source, binding.id)
      bindings.unshift({ source: desktopPlaybackSource[source], sourceTitle: binding.name,
        sourceKey: url, sourceUrl: url, epOffset: binding.epOffset })
    }
    const cover = typeof row.cover === 'string' && row.cover.startsWith('/api/tracks/')
      ? origin + row.cover : row.cover
    return { ...row, cover, bindings }
  }))
}

export function desktopRemote(snapshot: DesktopLibrarySnapshot): Library {
  const data: Library = { tracks: trackRows(fromWebSyncTracks(snapshot.data, snapshot)).tracks }
  for (const collection of DESKTOP_COLLECTIONS) data[collection] = snapshot.privateData[collection] ?? {}
  for (const { bgmId, source, binding } of snapshot.playbackBindings) {
    const track = data.tracks?.[String(bgmId)]
    if (track && binding) track[source] = binding
  }
  return data
}

export function getDesktopBatch(snapshot: DesktopLibrarySnapshot, before: Library, target: Library): DesktopLibraryBatch {
  const remote = trackList(before, snapshot.origin)
  const next = trackList(target, snapshot.origin)
  const patch = webTrackChanges(next, remote, webTrackSyncFingerprint(remote), true)
  const playbackChanges: PlaybackBindingEntry[] = []
  for (const [id, row] of Object.entries(target.tracks ?? {})) {
    for (const source of PLAYBACK_SOURCES) {
      const current = row[source] as PlaybackBinding | undefined
      const previous = before.tracks?.[id]?.[source] as PlaybackBinding | undefined
      if (!libraryEqual(current, previous)) playbackChanges.push({ bgmId: Number(id), source, binding: current ?? null })
    }
  }
  return {
    ...patch, accountId: snapshot.accountId, baseRev: snapshot.rev, batchId: crypto.randomUUID(),
    playbackChanges, privateChanges: privateLibraryChanges(before, target),
  }
}

export function imagesIn(library: Library): string[] {
  const names = new Set<string>()
  for (const row of Object.values(library.miaoyu ?? {})) {
    if (!Array.isArray(row.images)) continue
    for (const entry of row.images) {
      const image = asLibraryRow(entry)
      const name = `${image?.hash}.${image?.ext}`
      if (DESKTOP_IMAGE_NAME.test(name)) names.add(name)
      else throw new Error('妙语库含有无法识别的图片，原始记录已保留')
    }
  }
  return [...names]
}

export function legacyCoverRefs(tracks: AnimeTrack[]): [string, string][] {
  return tracks.flatMap(track => track.cover?.startsWith('archivist:') ? [[String(track.bgmId), track.cover]] : [])
}

export function decodeLegacy(records: Partial<Record<'anime' | 'homework' | 'miaoyu', string>>) {
  const anime = records.anime === undefined ? undefined : asLibraryRow(JSON.parse(records.anime))
  const workRaw: unknown = records.homework === undefined ? {} : JSON.parse(records.homework)
  const homework = Array.isArray(workRaw) ? { homework: workRaw } : asLibraryRow(workRaw)
  const miaoyu = records.miaoyu === undefined ? {} : asLibraryRow(JSON.parse(records.miaoyu))
  if ((records.anime !== undefined && (!anime || !Array.isArray(anime.tracks))) || !homework || !miaoyu
    || (records.miaoyu !== undefined && !Array.isArray(miaoyu.posts))) throw new Error('坚果云旧备份格式无法识别')
  const tracks = normalizeTracks(anime?.tracks ?? homework.tracks)
  const data: Library = trackRows(tracks)
  data.recommendations = rowsOf(normalizeRecommendations(anime?.recommendations))
  for (const collection of ['homework', 'jjc', 'pjjc', 'classic', 'log'] as const) {
    data[collection] = pageRows(collection, homework[collection])
  }
  data.miaoyu = pageRows('miaoyu', miaoyu.posts)
  return { data, images: asLibraryRow(miaoyu.images) ?? {}, covers: legacyCoverRefs(tracks) }
}
