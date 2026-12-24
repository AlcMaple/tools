import type { CalendarItem } from './api'
import { clearWatchIntent } from './watchIntent'

export const OPEN_EVENT = 'maple-find-anime'
export const WATCH_EVENT = 'maple-watch-anime'
export const CANCEL_WATCH_EVENT = 'maple-cancel-watch-login'

export type WatchRequest = CalendarItem & { watchEpisode?: number }

export function openFindAnime(): void {
  window.dispatchEvent(new Event(OPEN_EVENT))
}

export function requestAnimeWatch(item: CalendarItem, episode?: number): void {
  window.dispatchEvent(new CustomEvent(WATCH_EVENT, { detail: { ...item, watchEpisode: episode } }))
}

export function cancelWatchLogin(): void {
  clearWatchIntent()
  window.dispatchEvent(new Event(CANCEL_WATCH_EVENT))
}
