export const GOOD_EPISODE_NOTE_MAX_LENGTH = 60
export const GOOD_EPISODE_BATCH_SIZE = 64
export const GOOD_EPISODE_RECEIPT_TTL_MS = 24 * 60 * 60_000

export interface GoodEpisodeState {
  goodEpisodes: number[]
  goodEpisodeNotes: Record<number, string>
}

export type GoodEpisodeEdit =
  | { kind: 'set-mark'; episode: number; marked: boolean; protectNote?: true }
  | { kind: 'mark-range'; start: number; end: number }
  | { kind: 'set-note'; episode: number; text: string }
  | { kind: 'clear' }

export interface GoodEpisodeBatch {
  id: string
  edits: GoodEpisodeEdit[]
}

export interface GoodEpisodeReceipt {
  marks: GoodEpisodeState
  rejected: { index: number; reason: string }[]
}

export const isGoodEpisodeBatchId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)

export function parseGoodEpisodeEdit(raw: unknown): GoodEpisodeEdit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { kind, episode, marked, protectNote, text, start, end } = raw as Record<string, unknown>
  if (kind === 'clear') return { kind }
  if (kind === 'mark-range') {
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 1 || end < start || end - start >= 8 * 1024) return null
    return { kind, start, end }
  }
  if (typeof episode !== 'number' || !Number.isSafeInteger(episode) || episode < 1) return null
  if (kind === 'set-mark' && typeof marked === 'boolean') {
    if (protectNote === undefined) return { kind, episode, marked }
    if (protectNote === true && !marked) return { kind, episode, marked, protectNote }
  }
  if (kind === 'set-note' && typeof text === 'string' && text.length <= GOOD_EPISODE_NOTE_MAX_LENGTH) {
    return { kind, episode, text }
  }
  return null
}

export function parseGoodEpisodeBatch(id: unknown, raw: unknown): GoodEpisodeBatch | null {
  if (!isGoodEpisodeBatchId(id) || !Array.isArray(raw) || !raw.length || raw.length > GOOD_EPISODE_BATCH_SIZE) return null
  const edits: GoodEpisodeEdit[] = []
  for (const item of raw) {
    const edit = parseGoodEpisodeEdit(item)
    if (!edit) return null
    edits.push(edit)
  }
  return { id, edits }
}

export function applyGoodEpisodeEdits(state: GoodEpisodeState, edits: Iterable<GoodEpisodeEdit>): GoodEpisodeState {
  for (const edit of edits) state = applyGoodEpisodeEdit(state, edit)
  return state
}

export function goodEpisodeLimit(total: number | null, watched: number, episodes: readonly number[]): number {
  return total ?? Math.max(1, watched, episodes[episodes.length - 1] ?? 0)
}

export function applyGoodEpisodeEdit(state: GoodEpisodeState, edit: GoodEpisodeEdit): GoodEpisodeState {
  const { goodEpisodes, goodEpisodeNotes } = state
  if (edit.kind === 'clear') {
    return goodEpisodes.length ? { goodEpisodes: [], goodEpisodeNotes: {} } : state
  }

  if (edit.kind === 'mark-range') {
    const marked = new Set(goodEpisodes)
    for (let n = edit.start; n <= edit.end; n++) marked.add(n)
    return marked.size === goodEpisodes.length ? state : {
      goodEpisodes: [...marked].sort((a, b) => a - b), goodEpisodeNotes,
    }
  }

  const { episode } = edit
  const marked = goodEpisodes.includes(episode)
  if (edit.kind === 'set-note') {
    const text = edit.text.trim()
    if (!marked || text === (goodEpisodeNotes[episode] ?? '')) return state
    const notes = { ...goodEpisodeNotes }
    if (text) notes[episode] = text
    else delete notes[episode]
    return { goodEpisodes, goodEpisodeNotes: notes }
  }

  if (marked === edit.marked) return state
  if (edit.marked) {
    return { goodEpisodes: [...goodEpisodes, episode].sort((a, b) => a - b), goodEpisodeNotes }
  }
  const notes = { ...goodEpisodeNotes }
  delete notes[episode]
  return { goodEpisodes: goodEpisodes.filter(n => n !== episode), goodEpisodeNotes: notes }
}
