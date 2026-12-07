export const EXTERNAL_WATCH_MAX_EPISODES = 5000
export const EXTERNAL_WATCH_MAX_URL_LENGTH = 8192

export interface ExternalWatchConfig {
  revision: string
  total: number
  links: Record<string, string>
}

export interface ExternalWatchResult extends ExternalWatchConfig {
  catalogEpisodes?: number
  episodeWarning?: string
}

export type ExternalWatchLink = { url: string; kind: 'manual' | 'inferred' }

export function externalWatchUrl(value: string): string {
  const raw = value.trim()
  if (!raw || raw.length > EXTERNAL_WATCH_MAX_URL_LENGTH || /[\u0000-\u001f\u007f]/.test(raw)) return ''
  try {
    const url = new URL(raw)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : ''
  } catch {
    return ''
  }
}

export function externalWatchResolver(links: Record<string, string>, inferEarlier = false): (episode: number) => ExternalWatchLink | null {
  const entries = Object.entries(links)
    .filter(([, value]) => value.trim())
    .map(([key, value]) => ({ episode: Number(key), url: externalWatchUrl(value) }))
    .sort((a, b) => a.episode - b.episode)
  if (!entries.length || entries.some(entry => !Number.isSafeInteger(entry.episode) || entry.episode < 1 || !entry.url)) return () => null

  const parts = entries.map(entry => entry.url.match(/\d+|\D+/g) ?? [])
  const first = parts[0]
  const numeric = (part: string): boolean => /^\d+$/.test(part)
  const sameShape = parts.every(row => row.length === first.length && row.every((part, index) => numeric(first[index]) ? numeric(part) : part === first[index]))
  const changes: { index: number; start: number; step: number; width: number }[] = []
  let patternValid = sameShape
  if (sameShape) {
    for (let index = 0; index < first.length; index++) {
      if (!numeric(first[index])) continue
      const values = parts.map(row => Number(row[index]))
      if (values.some(value => !Number.isSafeInteger(value))) { patternValid = false; break }
      const before = first.slice(0, index).join('')
      const inEscape = /%(?:[0-9a-f])?$/i.test(before)
      let step = 0
      if (entries.length === 1) {
        if (!inEscape && values[0] === entries[0].episode && before.length >= new URL(entries[0].url).origin.length) step = 1
      } else {
        const span = entries[entries.length - 1].episode - entries[0].episode
        const difference = values[values.length - 1] - values[0]
        if (difference % span !== 0) { patternValid = false; break }
        step = difference / span
        if (values.some((value, i) => value !== values[0] + (entries[i].episode - entries[0].episode) * step)) { patternValid = false; break }
        if (step && (inEscape || before.length < new URL(entries[0].url).origin.length)) { patternValid = false; break }
      }
      if (step) {
        const padded = parts.some(row => row[index].length > 1 && row[index].startsWith('0'))
        changes.push({ index, start: values[0], step, width: padded ? Math.max(...parts.map(row => row[index].length)) : 0 })
      }
    }
  }
  if (entries.length === 1 && changes.length !== 1) patternValid = false
  if (!changes.length) patternValid = false

  return (episode: number): ExternalWatchLink | null => {
    if (!Number.isSafeInteger(episode) || episode < 1) return null
    const manual = links[String(episode)]
    if (manual !== undefined) {
      const url = externalWatchUrl(manual)
      return url ? { url, kind: 'manual' } : null
    }
    if (!patternValid || (!inferEarlier && episode < entries[0].episode)) return null
    const result = [...first]
    for (const change of changes) {
      const value = change.start + (episode - entries[0].episode) * change.step
      if (!Number.isSafeInteger(value) || value < 0) return null
      result[change.index] = String(value).padStart(change.width, '0')
    }
    const url = externalWatchUrl(result.join(''))
    return url ? { url, kind: 'inferred' } : null
  }
}
