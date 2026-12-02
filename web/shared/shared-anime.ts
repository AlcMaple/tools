const SHARED_ANIME_ID_START = -8_000_000_000_000_000

export const SHARED_ANIME_COVER_MAX_MB = 100
export const SHARED_ANIME_COVER_MAX_BYTES = SHARED_ANIME_COVER_MAX_MB * 1024 * 1024

export const isSharedAnimeId = (id: number): boolean => Number.isSafeInteger(id) && id < SHARED_ANIME_ID_START
export const isCatalogAnimeId = (id: number): boolean => Number.isSafeInteger(id) && (id > 0 || isSharedAnimeId(id))
export const isPrivateAnimeId = (id: number): boolean => Number.isSafeInteger(id) && id < 0 && !isSharedAnimeId(id)
export const sharedAnimeIdFor = (trackRowId: number): number => SHARED_ANIME_ID_START - trackRowId

export interface SharedAnimeFields {
  title: string
  originalTitle: string
  aliases: string[]
  summary: string
  date: string
  endDate: string
  episodes: number | null
  tags: string[]
}

export interface SharedAnime extends SharedAnimeFields { id: number; revision: string; cover: string }
