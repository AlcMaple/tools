import { detailPageUrl, girigiriPageId, girigiriPageUrl, isGirigiriId } from './girigiri-next'
import { NEXT_ORIGIN, nextAnimeId } from './xifan-next'

export const PLAYBACK_SOURCES = ['xifan', 'girigiri'] as const
export type PlaybackSource = typeof PLAYBACK_SOURCES[number]
export interface PlaybackBinding {
  id: string
  name: string
  epOffset: number
}
export interface PlaybackBindingEntry {
  bgmId: number
  source: PlaybackSource
  binding: PlaybackBinding | null
}

export const desktopPlaybackSource = { xifan: 'Xifan', girigiri: 'Girigiri' } as const

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function playbackBindingId(source: PlaybackSource, value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (source === 'girigiri') return isGirigiriId(value) ? value.toUpperCase() : null
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? value : null
}

export function playbackEpisodeOffset(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5000 ? value : null
}

export function playbackBindingKey(bgmId: number, source: PlaybackSource): string {
  return `${bgmId}:${source}`
}

export function parsePlaybackBindings(value: unknown, limit = Infinity): PlaybackBindingEntry[] | null {
  if (!Array.isArray(value) || value.length > limit) return null
  const seen = new Set<string>()
  const entries: PlaybackBindingEntry[] = []
  for (const raw of value) {
    const item = record(raw)
    if (!item) return null
    const { bgmId, source } = item
    if (typeof bgmId !== 'number' || !Number.isSafeInteger(bgmId) || bgmId <= 0
      || (source !== 'xifan' && source !== 'girigiri')) return null
    const key = playbackBindingKey(bgmId, source)
    if (seen.has(key)) return null
    seen.add(key)
    if (item.binding === null) {
      entries.push({ bgmId, source, binding: null })
      continue
    }
    const binding = record(item.binding)
    if (!binding) return null
    const id = playbackBindingId(source, binding.id)
    const epOffset = playbackEpisodeOffset(binding.epOffset)
    if (!id || epOffset === null || typeof binding.name !== 'string' || binding.name.length > 200) return null
    entries.push({ bgmId, source, binding: { id, name: binding.name, epOffset } })
  }
  return entries
}

export function readDesktopPlaybackBinding(source: PlaybackSource, value: unknown): PlaybackBinding | null {
  const raw = record(value)
  if (!raw || raw.source !== desktopPlaybackSource[source]) return null
  const url = typeof raw.sourceUrl === 'string' && raw.sourceUrl ? raw.sourceUrl : raw.sourceKey
  if (typeof url !== 'string' || !url.trim()) return null
  let id: string
  try {
    if (source === 'xifan') {
      const page = new URL(url)
      if (page.origin !== NEXT_ORIGIN || page.username || page.password) return null
      id = String(nextAnimeId(page.href))
    } else {
      id = playbackBindingId(source, url) ?? girigiriPageId(girigiriPageUrl(url).pathname)
    }
  } catch {
    // 老站编号和媒体直链没有稳定的新版条目标识，只保留在原设备。
    return null
  }
  return { id, name: typeof raw.sourceTitle === 'string' ? raw.sourceTitle.slice(0, 200) : '', epOffset: playbackEpisodeOffset(raw.epOffset) ?? 0 }
}

export function playbackBindingUrl(source: PlaybackSource, id: string): string {
  return source === 'xifan' ? `${NEXT_ORIGIN}/anime/${id}` : detailPageUrl(id)
}
