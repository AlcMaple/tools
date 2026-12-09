import {
  normalizeTracks,
  type AnimeBinding,
  type AnimeStatus,
  type AnimeTrack,
} from '../stores/animeTrackStore'
import { weekdayFromAirDate } from './airDate'
import {
  PLAYBACK_SOURCES, desktopPlaybackSource, playbackBindingKey, playbackBindingUrl, readDesktopPlaybackBinding,
  type PlaybackBinding, type PlaybackBindingEntry, type PlaybackSource,
} from '../../../../web/shared/playback-binding'

interface WebSyncTrack {
  bgmId: number
  status: 'watching' | 'plan' | 'considering' | 'done'
  episode: number
  totalEpisodes: number | null
  title: string
  titleCn: string
  cover: string
  airWeekday?: number
  airDate: string
  bgmTags: string[]
  userTags: string[]
  aliases: string[]
  observeCount: number
  updatedAt: number
  extra: Record<string, unknown>
}

export interface WebTrackChanges {
  data: Array<Partial<WebSyncTrack> & { bgmId: number }>
  deletedIds: number[]
  playbackChanges?: PlaybackBindingEntry[]
}

const APP_STATUSES: ReadonlyArray<AnimeStatus> = ['plan', 'watching', 'completed', 'considering']

function webStatus(status: AnimeStatus): WebSyncTrack['status'] {
  return status === 'completed' ? 'done' : status
}

function appStatus(status: unknown): AnimeStatus {
  if (status === 'done') return 'completed'
  if (status === 'watching') return 'watching'
  if (status === 'considering') return 'considering'
  return 'plan'
}

/**
 * app 的富记录 → 网页版的瘦列 + extra。
 *
 * 公共字段单独投影,让网页能正常筛选和编辑;网页不认识的字段全部塞进 extra。
 * 网页端现在自己也有「观望」和观望次数,两边状态一一对应,不再需要折叠 + `extra.appStatus`
 * 兜回来那套(老数据里的 `extra.appStatus` 仍然认,见 fromWebSyncTracks)。
 */
export function toWebSyncTracks(tracks: AnimeTrack[]): WebSyncTrack[] {
  return tracks.map((track, appOrder) => {
    const weekday = track.airWeekday || weekdayFromAirDate(track.airDate)
    return {
      bgmId: track.bgmId,
      status: webStatus(track.status),
      episode: track.episode,
      totalEpisodes: track.totalEpisodes ?? null,
      title: track.title,
      titleCn: track.titleCn ?? '',
      cover: track.cover ?? '',
      // 有周历列就用精确值,老记录只有首播日期时用日期的星期兜底。未知时**省略字段** ——
      // 让服务器保留已有值,不能拿 0 把网页已经知道的星期覆盖掉。
      ...(weekday ? { airWeekday: weekday } : {}),
      airDate: track.airDate ?? '',
      bgmTags: track.bgmTags,
      userTags: track.userTags,
      aliases: track.aliases,
      // 观望次数是网页也要读写的正式字段。**不再往 extra 里塞一份** —— 一份数据两处存,
      // 迟早对不上(见 AGENTS「一份数据拆成两半」)。
      observeCount: track.observeCount,
      updatedAt: new Date(track.updatedAt).getTime() || Date.now(),
      extra: {
        appStatus: track.status,
        subjectType: track.subjectType,
        notes: track.notes,
        favorite: track.favorite,
        novelVolume: track.novelVolume,
        novelChapter: track.novelChapter,
        goodEpisodes: track.goodEpisodes,
        goodEpisodeNotes: track.goodEpisodeNotes,
        startedAt: track.startedAt,
        // 服务端列表按更新时间排序,不能把那个顺序当成本地的添加顺序。显式带上插入位置
        // 拉回时才能还原用户原来的列表顺序。
        appOrder,
      },
    }
  })
}

/**
 * 网页记录 → app 记录。先展开 extra,再用公共字段覆盖,确保网页对进度、标签、标题的修改能回来;
 * 最后统一走 store 的 normalize,老记录和缺字段的记录都能安全补默认值。
 */
export function fromWebSyncTracks(input: unknown, site?: { origin: string; accountId: number }): AnimeTrack[] {
  if (!Array.isArray(input)) throw new Error('网页版没有返回完整的追番列表')
  const ids = new Set<number>()
  const projected = input.map((value, remoteIndex) => {
    if (!value || typeof value !== 'object') throw new Error('网页版有无法读取的追番记录')
    const row = value as Record<string, unknown>
    const id = row.bgmId
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id === 0 || ids.has(id)) throw new Error('网页版追番编号无效或重复')
    ids.add(id)
    const extra = row.extra && typeof row.extra === 'object' && !Array.isArray(row.extra)
      ? row.extra as Record<string, unknown>
      : {}
    const preserved = APP_STATUSES.includes(extra.appStatus as AnimeStatus)
      ? extra.appStatus as AnimeStatus
      : null
    // 老同步数据里「观望」是被折成 `plan` 存的,真状态藏在 `extra.appStatus`。那批数据
    // 必须继续认,否则升级后所有观望记录一次性退化成想看(下次上传就会写成正式的
    // `considering` + observeCount,自动痊愈)。
    const legacyConsidering = preserved === 'considering' && row.status === 'plan'
    const status = preserved && (webStatus(preserved) === row.status || legacyConsidering)
      ? preserved
      : appStatus(row.status)
    const updatedAtMs = Number(row.updatedAt)
    const createdAtMs = Number(row.createdAt)
    const startedAtMs = typeof extra.startedAt === 'string' ? Date.parse(extra.startedAt) : NaN
    const appOrder = extra.appOrder
    const formalObserve = Number(row.observeCount)
    const legacyObserve = Number(extra.observeCount)
    const observeCount = Number.isInteger(formalObserve) && formalObserve >= 0
      ? legacyConsidering && formalObserve === 0 && Number.isInteger(legacyObserve) && legacyObserve > 0
        ? legacyObserve
        : formalObserve
      : Number.isInteger(legacyObserve) && legacyObserve >= 0 ? legacyObserve : 0
    let cover = typeof row.cover === 'string' ? row.cover : ''
    if (site && cover === `/api/tracks/${id}/cover-file`) {
      const reference = new URL(cover, site.origin)
      reference.hash = `maple-account=${site.accountId}`
      cover = reference.href
    } else if (site && !cover && typeof row.publicCover === 'string' && row.publicCover.startsWith(`/api/catalog/${id}/cover-file?`)) {
      cover = new URL(row.publicCover, site.origin).href
    }
    return {
      appOrder: typeof appOrder === 'number' && Number.isSafeInteger(appOrder) && appOrder >= 0 ? appOrder : null,
      remoteIndex,
      // 旧同步数据还没有 appOrder，但 app 的 startedAt 一直存在，可据此恢复
      // 原始添加顺序；纯网页创建的记录再用 updatedAt 当创建时刻兜底。
      createdAt: Number.isFinite(startedAtMs)
        ? startedAtMs : dateValue(createdAtMs) || dateValue(updatedAtMs),
      value: {
        ...extra,
        bindings: [],
        bgmId: id,
        subjectType: extra.subjectType ?? row.subjectType,
        status,
        episode: Number(row.episode) || 0,
        totalEpisodes: row.totalEpisodes == null ? undefined : Number(row.totalEpisodes),
        title: typeof row.title === 'string' ? row.title : '',
        titleCn: typeof row.titleCn === 'string' && row.titleCn ? row.titleCn : undefined,
        cover: cover || undefined,
        airDate: typeof row.airDate === 'string' ? row.airDate : undefined,
        airWeekday: Number.isInteger(Number(row.airWeekday))
          && Number(row.airWeekday) >= 1 && Number(row.airWeekday) <= 7
          ? Number(row.airWeekday)
          : undefined,
        observeCount,
        bgmTags: Array.isArray(row.bgmTags) ? row.bgmTags : [],
        userTags: Array.isArray(row.userTags) ? row.userTags : [],
        aliases: Array.isArray(row.aliases) ? row.aliases : [],
        startedAt: new Date(Number.isFinite(startedAtMs) ? startedAtMs : dateValue(createdAtMs) || dateValue(updatedAtMs)).toISOString(),
        updatedAt: new Date(dateValue(updatedAtMs)).toISOString(),
      },
    }
  })
  projected.sort((a, b) => {
    if (a.appOrder !== null && b.appOrder !== null) return a.appOrder - b.appOrder
    if (a.appOrder !== null) return -1
    if (b.appOrder !== null) return 1
    return a.createdAt - b.createdAt || a.remoteIndex - b.remoteIndex
  })
  return normalizeTracks(projected.map((entry) => entry.value))
}

function dateValue(value: number): number {
  return Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : 0
}

/** 上传后回读只比较跨端协议拥有的语义；不含 updatedAt（服务器会夹掉未来时钟）。 */
export function webTrackSyncFingerprint(tracks: AnimeTrack[]): string {
  const projected = tracks.map((track) => ({
    bgmId: track.bgmId,
    subjectType: track.subjectType,
    status: track.status,
    episode: track.episode,
    totalEpisodes: track.totalEpisodes ?? null,
    title: track.title,
    titleCn: track.titleCn ?? '',
    cover: track.cover ?? '',
    airDate: track.airDate ?? '',
    airWeekday: track.airWeekday ?? 0,
    bgmTags: track.bgmTags,
    userTags: track.userTags,
    aliases: track.aliases,
    observeCount: track.observeCount,
    notes: track.notes,
    favorite: track.favorite,
    novelVolume: track.novelVolume,
    novelChapter: track.novelChapter,
    goodEpisodes: track.goodEpisodes,
    goodEpisodeNotes: track.goodEpisodeNotes,
    startedAt: track.startedAt,
  }))
  projected.sort((a, b) => a.bgmId - b.bgmId)
  return JSON.stringify(projected)
}

function populated(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value > 0
  return !!value && typeof value === 'object' && Object.keys(value).length > 0
}

function changedValues(next: Record<string, unknown>, base: Record<string, unknown>, allowEmpty: boolean): Record<string, unknown> {
  return Object.fromEntries(Object.entries(next).filter(([key, value]) =>
    JSON.stringify(value) !== JSON.stringify(base[key]) && (allowEmpty || populated(value))))
}

export function webTrackChanges(local: AnimeTrack[], remote: AnimeTrack[], snapshot: string, canDelete: boolean, desktop = false): WebTrackChanges {
  const stored: unknown = snapshot ? JSON.parse(snapshot) : []
  const baseline = normalizeTracks(stored)
  if (!Array.isArray(stored) || baseline.length !== stored.length) throw new Error('上次同步记录不完整，请先拉取网页版追番')
  const beforeTracks = new Map(baseline.map(track => [track.bgmId, track]))
  const beforeRows = new Map(toWebSyncTracks(baseline).map(row => [row.bgmId, row]))
  const remoteRows = new Map(toWebSyncTracks(remote).map(row => [row.bgmId, row]))
  const localById = new Map(local.map(track => [track.bgmId, track]))
  const deletedIds = [...beforeRows.keys()].filter(id => !localById.has(id) && remoteRows.has(id))
  if (deletedIds.length && !canDelete) throw new Error('网页版有新改动，请先拉取并核对要删除的追番')
  const data: WebTrackChanges['data'] = []
  for (const row of toWebSyncTracks(local)) {
    const { bgmId, updatedAt, extra, ...fields } = row
    const currentRemote = remoteRows.get(bgmId)
    const before = beforeRows.get(bgmId)
    if (!currentRemote) {
      if (!before) data.push(row)
      else {
        const track = localById.get(bgmId)!
        if (webTrackSyncFingerprint([track]) !== webTrackSyncFingerprint([beforeTracks.get(bgmId)!])) {
          throw new Error(`网页版已移除或关联「${row.titleCn || row.title}」，请先拉取追番`)
        }
      }
      continue
    }
    const base = before ?? currentRemote
    const { appOrder: _order, startedAt, subjectType, ...extraFields } = extra
    const changes = changedValues(fields, { ...base }, !!before)
    // 初次同步无法区分默认空值与手动清除。保留网页已有值，等到本机有基线后才同步清空操作。
    const extraChanges = changedValues(desktop ? { ...extraFields, startedAt, subjectType } : extraFields, base.extra, !!before)
    if (Object.keys(changes).length || Object.keys(extraChanges).length) {
      data.push({ bgmId, updatedAt, ...changes, ...(Object.keys(extraChanges).length ? { extra: extraChanges } : {}) })
    }
  }
  return { data, deletedIds }
}

function playbackIndex(entries: readonly PlaybackBindingEntry[]): Map<string, PlaybackBinding | null> {
  return new Map(entries.map(entry => [playbackBindingKey(entry.bgmId, entry.source), entry.binding]))
}

function desktopBindingFor(track: AnimeTrack, source: PlaybackSource): AnimeBinding | undefined {
  const slot = desktopPlaybackSource[source]
  return track.bindings.find(binding => binding.source === slot && !binding.webAccount)
    ?? track.bindings.find(binding => binding.source === slot)
}

function fromPlaybackBinding(source: PlaybackSource, binding: PlaybackBinding, account: string): AnimeBinding {
  const url = playbackBindingUrl(source, binding.id)
  return {
    source: desktopPlaybackSource[source],
    sourceTitle: binding.name,
    sourceKey: url,
    sourceUrl: url,
    epOffset: binding.epOffset,
    webAccount: account,
  }
}

export function mergeWebTracks(
  remote: AnimeTrack[], local: AnimeTrack[], entries: readonly PlaybackBindingEntry[], account: string,
  useWeb?: ReadonlySet<string>,
): AnimeTrack[] {
  const localById = new Map(local.map(track => [track.bgmId, track]))
  const ids = new Set(remote.map(track => track.bgmId))
  const incoming = playbackIndex(entries)
  return [...remote, ...local.filter(track => !ids.has(track.bgmId))].map(track => {
    let bindings = [...(localById.get(track.bgmId)?.bindings ?? [])]
    for (const source of PLAYBACK_SOURCES) {
      const key = playbackBindingKey(track.bgmId, source)
      const selected = incoming.get(key)
      if (selected === undefined) continue
      const slot = desktopPlaybackSource[source]
      const matches = bindings.filter(binding => binding.source === slot)
      const kept = matches.filter(binding => binding.webAccount !== account)
      if (kept.length && !(selected && useWeb?.has(key))) {
        bindings = bindings.filter(binding => binding.source !== slot || binding.webAccount !== account)
        // 合集偏移只可用于同一条目，不能借此把手动绑定的地址换掉。
        if (selected) bindings = bindings.map(binding => kept.includes(binding) && !binding.webAccount
          && readDesktopPlaybackBinding(source, binding)?.id === selected.id && (binding.epOffset ?? 0) !== selected.epOffset
          ? { ...binding, epOffset: selected.epOffset }
          : binding)
        continue
      }
      // 只替换由本账号拉取的副本；未返回该源时保留本机，明确移除才删除副本。
      if (matches.length || selected) {
        bindings = bindings.filter(binding => binding.source !== slot)
        if (selected) bindings.push(fromPlaybackBinding(source, selected, account))
      }
    }
    return { ...track, bindings }
  })
}

export function playbackPullConflicts(local: AnimeTrack[], entries: PlaybackBindingEntry[], account: string) {
  const tracks = new Map(local.map(track => [track.bgmId, track]))
  return entries.flatMap(({ bgmId, source, binding }) => {
    const track = tracks.get(bgmId)
    if (!track || !binding) return []
    const slot = desktopBindingFor(track, source)
    if (!slot || slot.webAccount === account || readDesktopPlaybackBinding(source, slot)?.id === binding.id) return []
    return [{
      key: playbackBindingKey(bgmId, source),
      title: track.titleCn || track.title,
      source: source === 'xifan' ? '稀饭' : 'Girigiri',
      localName: slot.sourceTitle,
      webName: binding.name,
    }]
  })
}

export interface PlaybackSyncBaseline {
  entries: PlaybackBindingEntry[]
  matched: string[]
}

export function playbackSyncBaseline(
  local: AnimeTrack[], entries: PlaybackBindingEntry[], account: string,
): PlaybackSyncBaseline {
  const tracks = new Map(local.map(track => [track.bgmId, track]))
  const matched: string[] = []
  for (const entry of entries) {
    const track = tracks.get(entry.bgmId)
    if (!track || !entry.binding) continue
    const localBinding = desktopBindingFor(track, entry.source)
    if (localBinding && (!localBinding.webAccount || localBinding.webAccount === account)
      && readDesktopPlaybackBinding(entry.source, localBinding)?.id === entry.binding.id) {
      matched.push(playbackBindingKey(entry.bgmId, entry.source))
    }
  }
  return { entries, matched }
}

export function webPlaybackChanges(
  local: AnimeTrack[], remote: PlaybackBindingEntry[], before: PlaybackSyncBaseline | undefined,
): PlaybackBindingEntry[] {
  const current = playbackIndex(remote)
  const previous = playbackIndex(before?.entries ?? [])
  const matched = new Set(before?.matched ?? [])
  const changes: PlaybackBindingEntry[] = []
  for (const track of local) {
    if (track.bgmId <= 0) continue
    for (const source of PLAYBACK_SOURCES) {
      const key = playbackBindingKey(track.bgmId, source)
      const stored = current.get(key)
      const prior = previous.get(key)
      const slot = desktopBindingFor(track, source)
      const binding = readDesktopPlaybackBinding(source, slot)
      if (!slot) {
        // 只有曾在本机存在且仍与云端基线相同的绑定，缺失才表示主动移除。
        if (matched.has(key) && stored && stored.id === prior?.id && stored.epOffset === prior.epOffset) {
          changes.push({ bgmId: track.bgmId, source, binding: null })
        }
      } else if (!slot.webAccount && binding && stored?.id !== binding.id && prior?.id !== binding.id) {
        changes.push({ bgmId: track.bgmId, source, binding })
      }
    }
  }
  return changes
}
