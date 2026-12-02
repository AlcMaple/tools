import type { TrackStatus } from '../api'

export type TrackFilter = 'all' | TrackStatus

export interface TracksNavigationMemory {
  readonly ownerId: number | null
  filter: TrackFilter
  query: string
  tags: ReadonlySet<string>
}

export function tracksNavigationForOwner(previous: TracksNavigationMemory | null, ownerId: number | null): TracksNavigationMemory {
  if (previous?.ownerId === ownerId) return previous
  return { ownerId, filter: 'all', query: '', tags: new Set<string>() }
}

export function rememberTracksNavigation(memory: TracksNavigationMemory, patch: Partial<Pick<TracksNavigationMemory, 'filter' | 'query' | 'tags'>>): void {
  Object.assign(memory, patch)
}
