import {
  asLibraryRow, DESKTOP_COLLECTIONS, DESKTOP_IMAGE_NAME, desktopKey, desktopLocalKeys, libraryEqual, mergeLibrary, privateLibraryChanges,
  type DesktopLibraryBatch, type DesktopLibrarySnapshot, type Library, type LibraryCollection, type LibraryConflict, type LibraryRow,
} from '../../../../web/shared/desktop-library'
import {
  desktopPlaybackSource, PLAYBACK_SOURCES, readDesktopPlaybackBinding, playbackBindingUrl,
  type PlaybackBinding, type PlaybackBindingEntry,
} from '../../../../web/shared/playback-binding'
import { normalizeTracks, type AnimeBinding, type AnimeTrack } from './animeTrackStore'
import { normalizeRecommendations } from './recommendationStore'
import { fromWebSyncTracks, webTrackChanges, webTrackSyncFingerprint } from '../utils/webTrackSync'
import { normalizeClassic, normalizeHomework, normalizeLog, normalizePjjc, type ClassicGroup, type DefenseGroup } from '../pages/homework/shared'

export const legacyKeys = desktopLocalKeys

export type PageCollection = 'homework' | 'jjc' | 'pjjc' | 'classic' | 'log' | 'miaoyu'
export const migrationCategories = ['anime', 'manga', 'novel', 'recommendations', 'homework', 'miaoyu', 'judge'] as const
export const migrationChoices = ['web', 'desktop', 'merge'] as const
export type MigrationCategory = typeof migrationCategories[number]
export type MigrationChoice = typeof migrationChoices[number]
export type MigrationChoices = Record<MigrationCategory, MigrationChoice>
export type MigrationResolutions = Record<string, 'web' | 'desktop'>
export const migrationConflictKey = ({ collection, id, field }: LibraryConflict): string => JSON.stringify([collection, id, field])

export interface MigrationPreview {
  local: Library
  web: Library
  tombstones: DesktopLibrarySnapshot['tombstones']
  legacyCovers: Record<string, string>
  judgeCount: number
  source: 'installed' | 'current'
  defaults: MigrationChoices
  refreshed?: boolean
}

export function migrationPlan(preview: MigrationPreview, choices: MigrationChoices, resolutions: MigrationResolutions) {
  const { local, web, tombstones, legacyCovers, judgeCount } = preview
  const withCovers = { ...local, tracks: Object.fromEntries(Object.entries(local.tracks ?? {}).map(([id, row]) =>
    [id, legacyCovers[id] ? { ...row, cover: legacyCovers[id] } : row])) }
  const combined = mergeLibrary({}, withCovers, web, tombstones, true)
  const unresolved: LibraryConflict[] = []
  const view: Library = { imports: web.imports }
  const covers: [string, string][] = []
  const records: { category: MigrationCategory; key: string; title: string; web: string; desktop: string }[] = []
  const changes = Object.fromEntries(migrationCategories.map(category => [category, {
    web: 0, desktop: 0, added: 0, overwritten: 0, removed: 0, desktopAdded: 0, desktopOverwritten: 0, desktopRemoved: 0,
  }])) as Record<MigrationCategory, {
    web: number; desktop: number; added: number; overwritten: number; removed: number
    desktopAdded: number; desktopOverwritten: number; desktopRemoved: number
  }>
  changes.judge.web = changes.judge.desktop = judgeCount
  const categoryOf = (collection: LibraryCollection, id: string): MigrationCategory => {
    if (collection === 'tracks' || collection === 'bindings') {
      const type = (web.tracks?.[id] ?? local.tracks?.[id])?.subjectType
      return type === 'manga' || type === 'novel' ? type : 'anime'
    }
    if (collection === 'recommendations' || collection === 'miaoyu') return collection
    return 'homework'
  }
  for (const issue of combined.conflicts) {
    if (choices[categoryOf(issue.collection, issue.id)] !== 'merge') continue
    const pick = resolutions[migrationConflictKey(issue)]
    if (!pick) { unresolved.push(issue); continue }
    if (pick === 'web') continue
    const row = combined.view[issue.collection]?.[issue.id]
    if (row && issue.field !== null) row[issue.field] = issue.local
  }
  for (const collection of ['tracks', ...DESKTOP_COLLECTIONS] as const) {
    if (collection === 'imports') continue
    const before = web[collection] ?? {}
    const device = withCovers[collection] ?? {}
    const target: Record<string, LibraryRow> = Object.create(null)
    for (const id of new Set([...Object.keys(before), ...Object.keys(device)])) {
      const category = categoryOf(collection, id)
      const choice = choices[category]
      let row = choice === 'web' ? before[id] : choice === 'desktop' ? device[id] : combined.view[collection]?.[id]
      if (collection === 'bindings' && !view.tracks?.[id]) row = undefined
      const totals = changes[category]
      if (collection !== 'bindings') {
        if (before[id]) totals.web++
        if (device[id]) totals.desktop++
        const bindings = choice === 'web' ? web.bindings?.[id] : choice === 'desktop' ? local.bindings?.[id]
          : combined.view.bindings?.[id]
        const differs = (source: LibraryRow | undefined, sourceBindings: LibraryRow | undefined) =>
          !sameContent(row, source) || (collection === 'tracks' && !sameContent(bindings, sourceBindings))
        const webAction = row ? !before[id] ? '新增' : differs(before[id], web.bindings?.[id]) ? '覆盖' : '' : before[id] ? '移除' : ''
        const desktopAction = row ? !device[id] ? '新增' : differs(device[id], local.bindings?.[id]) ? '覆盖' : '' : device[id] ? '移除' : ''
        if (webAction === '新增') totals.added++
        if (webAction === '覆盖') totals.overwritten++
        if (webAction === '移除') totals.removed++
        if (desktopAction === '新增') totals.desktopAdded++
        if (desktopAction === '覆盖') totals.desktopOverwritten++
        if (desktopAction === '移除') totals.desktopRemoved++
        if (webAction || desktopAction) {
          const value = row ?? before[id] ?? device[id]
          const title = value.titleCn || value.title || value.text || value.toWhom
          records.push({ category, key: collection + ':' + id,
            title: typeof title === 'string' && title ? title : id, web: webAction, desktop: desktopAction })
        }
      }
      if (!row) continue
      if (collection === 'tracks' && typeof row.cover === 'string' && row.cover.startsWith('archivist:')) {
        covers.push([id, row.cover])
        const { cover: _cover, ...portable } = row
        row = portable
      }
      target[id] = row
    }
    view[collection] = target
  }
  return { view, changes, covers, unresolved, records }
}

export function sameContent(a: LibraryRow | undefined, b: LibraryRow | undefined): boolean {
  if (!a || !b) return a === b
  const { updatedAt: _a, ...left } = a
  const { updatedAt: _b, ...right } = b
  return libraryEqual(left, right)
}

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
  const patch = webTrackChanges(next, remote, webTrackSyncFingerprint(remote), true, true)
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
    data: patch.data.map(row => {
      const beforeCover = before.tracks?.[String(row.bgmId)]?.cover
      if (!beforeCover || !Object.hasOwn(row, 'cover')) return row
      if (snapshot.desktopCoverChanges) return { ...row, replaceCover: true }
      if (!row.cover || String(beforeCover).includes('/cover-file')) throw new Error('网页服务需要更新后才能替换账号封面')
      return row
    }),
    playbackChanges, privateChanges: privateLibraryChanges(before, target),
  }
}

type BatchChanges = Pick<DesktopLibraryBatch, 'data' | 'deletedIds' | 'playbackChanges' | 'privateChanges'>
const emptyChanges = (): BatchChanges => ({ data: [], deletedIds: [], playbackChanges: [], privateChanges: [] })

export function splitDesktopBatch(batch: DesktopLibraryBatch): DesktopLibraryBatch[] {
  const byTrack = new Map<number, BatchChanges>()
  const changesFor = (id: number): BatchChanges => {
    const existing = byTrack.get(id)
    if (existing) return existing
    const changes = emptyChanges()
    byTrack.set(id, changes)
    return changes
  }
  for (const row of batch.data) changesFor(Number(row.bgmId)).data.push(row)
  for (const id of batch.deletedIds) changesFor(id).deletedIds.push(id)
  for (const change of batch.playbackChanges) changesFor(change.bgmId).playbackChanges.push(change)

  const groups = [...byTrack.values()]
  for (const change of batch.privateChanges) {
    const group = emptyChanges()
    group.privateChanges.push(change)
    groups.push(group)
  }
  const encoder = new TextEncoder()
  const chunks: DesktopLibraryBatch[] = []
  let changes = emptyChanges()
  let entries = 0
  let bytes = 0
  const flush = (): void => {
    chunks.push({ ...changes, accountId: batch.accountId, baseRev: batch.baseRev, batchId: crypto.randomUUID() })
    changes = emptyChanges()
    entries = 0
    bytes = 0
  }
  // 同一部追番的记录和片源同批提交，避免写到一半时另一端读到不完整的条目
  for (const group of groups) {
    const groupBytes = encoder.encode(JSON.stringify(group)).byteLength
    if (entries && (entries >= 128 || bytes + groupBytes > 512 * 1024)) flush()
    changes.data.push(...group.data)
    changes.deletedIds.push(...group.deletedIds)
    changes.playbackChanges.push(...group.playbackChanges)
    changes.privateChanges.push(...group.privateChanges)
    entries++
    bytes += groupBytes
  }
  if (entries) flush()
  return chunks
}

export function desktopBatchResult(before: Library, target: Library, batch: DesktopLibraryBatch): Library {
  const result: Library = { ...before }
  const rowsFor = (collection: keyof Library): Record<string, LibraryRow> =>
    result[collection] !== before[collection] ? result[collection]! : (result[collection] = { ...before[collection] })
  for (const row of batch.data) {
    const id = String(row.bgmId)
    const track = target.tracks?.[id]
    if (track) rowsFor('tracks')[id] = track
  }
  for (const change of batch.playbackChanges) {
    const id = String(change.bgmId)
    const track = target.tracks?.[id]
    if (track) rowsFor('tracks')[id] = track
  }
  for (const id of batch.deletedIds) delete rowsFor('tracks')[String(id)]
  for (const { collection, id, value } of batch.privateChanges) {
    if (value === null) delete rowsFor(collection)[id]
    else rowsFor(collection)[id] = value
  }
  return result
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

export function readMigrationSource(records: Record<string, string>) {
  const parse = (key: string): unknown[] => {
    if (!Object.hasOwn(records, key)) return []
    const value: unknown = JSON.parse(records[key])
    if (!Array.isArray(value)) throw new Error('本机旧记录格式无法识别，迁移未开始')
    return value
  }
  const rawTracks = parse(legacyKeys.tracks)
  const tracks = normalizeTracks(rawTracks)
  if (tracks.length !== rawTracks.length) throw new Error('本机追番含有无法识别或重复的记录，迁移未开始')
  const data: Library = trackRows(tracks)
  for (const value of rawTracks) {
    const raw = asLibraryRow(value)
    const row = data.tracks?.[String(raw?.bgmId)]
    if (row && typeof raw?.updatedAt !== 'string') delete row.updatedAt
  }
  const rawRecs = parse(legacyKeys.recommendations)
  const recs = normalizeRecommendations(rawRecs)
  if (recs.length !== rawRecs.length) throw new Error('本机推荐含有无法识别的记录，迁移未开始')
  data.recommendations = rowsOf(recs)
  for (const collection of ['homework', 'jjc', 'pjjc', 'classic', 'log', 'miaoyu'] as const) {
    const raw = parse(legacyKeys[collection])
    const rows = pageRows(collection, raw)
    if (Object.keys(rows).length !== raw.length) throw new Error('本机资料库含有无法识别或重复的记录，迁移未开始')
    data[collection] = rows
  }
  return { data, covers: legacyCoverRefs(tracks) }
}
