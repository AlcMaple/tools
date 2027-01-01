export const GOOD_EPISODE_NOTE_MAX_LENGTH = 4000
export const GOOD_EPISODE_BATCH_SIZE = 64
export const GOOD_EPISODE_RECEIPT_TTL_MS = 24 * 60 * 60_000

export type EpisodeTime = [startSeconds: number, endSeconds: number]
export type EpisodeTimes = Record<number, EpisodeTime[]>

export function validEpisodeTime(value: unknown): value is EpisodeTime {
  return Array.isArray(value) && value.length === 2 && value.every(Number.isSafeInteger)
    && value[0] >= 0 && value[0] < value[1] && value[1] < 180 * 60
}

export function formatEpisodeTime(seconds: number): string {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}

export interface GoodEpisodeState {
  goodEpisodeTimes?: EpisodeTimes
  goodEpisodes: number[]
  goodEpisodeNotes: Record<number, string>
}

export type GoodEpisodeEdit =
  | { kind: 'set-mark'; episode: number; marked: boolean; protectNote?: true }
  | { kind: 'mark-range'; start: number; end: number }
  | { kind: 'set-note'; episode: number; text: string }
  | { kind: 'time'; episode: number; from: EpisodeTime | null; to: EpisodeTime | null }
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
  const { kind, episode, marked, protectNote, text, start, end, from, to } = raw as Record<string, unknown>
  if (kind === 'clear') return { kind }
  if (kind === 'mark-range') {
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 1 || end < start || end - start >= 8 * 1024) return null
    return { kind, start, end }
  }
  if (typeof episode !== 'number' || !Number.isSafeInteger(episode) || episode < 1) return null
  if (kind === 'time' && (from === null || validEpisodeTime(from)) && (to === null || validEpisodeTime(to)) && (from || to)) {
    return { kind, episode, from, to }
  }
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
  const times = state.goodEpisodeTimes
  const keep = times ? { goodEpisodeTimes: times } : {}
  if (edit.kind === 'clear') {
    return goodEpisodes.length ? { goodEpisodes: [], goodEpisodeNotes: {}, ...(times && { goodEpisodeTimes: undefined }) } : state
  }

  if (edit.kind === 'mark-range') {
    const marked = new Set(goodEpisodes)
    for (let n = edit.start; n <= edit.end; n++) marked.add(n)
    return marked.size === goodEpisodes.length ? state : {
      ...keep, goodEpisodes: [...marked].sort((a, b) => a - b), goodEpisodeNotes,
    }
  }

  const { episode } = edit
  const marked = goodEpisodes.includes(episode)
  if (edit.kind === 'time') {
    if (!marked) return state
    // 用原时间而非数组下标定位，避免另一端插入片段后改错对象
    const list = [...(times?.[episode] ?? [])]
    const find = ([a, b]: EpisodeTime) => list.findIndex(([x, y]) => a === x && b === y)
    if (edit.from) {
      const index = find(edit.from)
      if (index < 0) return state
      list.splice(index, 1)
    }
    if (edit.to) {
      if (find(edit.to) >= 0) return state
      list.push(edit.to)
      list.sort(([a, b], [c, d]) => a - c || b - d)
    }
    const next = { ...times }
    if (list.length) next[episode] = list
    else delete next[episode]
    return { goodEpisodes, goodEpisodeNotes, goodEpisodeTimes: Object.keys(next).length ? next : undefined }
  }
  if (edit.kind === 'set-note') {
    const text = edit.text.trim()
    if (!marked || text === (goodEpisodeNotes[episode] ?? '')) return state
    const notes = { ...goodEpisodeNotes }
    if (text) notes[episode] = text
    else delete notes[episode]
    return { ...keep, goodEpisodes, goodEpisodeNotes: notes }
  }

  if (marked === edit.marked) return state
  if (edit.marked) {
    return { ...keep, goodEpisodes: [...goodEpisodes, episode].sort((a, b) => a - b), goodEpisodeNotes }
  }
  const notes = { ...goodEpisodeNotes }
  delete notes[episode]
  const next = { ...times }
  delete next[episode]
  return { ...(times && { goodEpisodeTimes: Object.keys(next).length ? next : undefined }), goodEpisodes: goodEpisodes.filter(n => n !== episode), goodEpisodeNotes: notes }
}
