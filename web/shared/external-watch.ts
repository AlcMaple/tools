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

interface Sample { episode: number; url: string }
interface Pattern { prefix: string; suffix: string; start: number; width: number; step: number }

// 只替换原串中的数字，不经 URLSearchParams 重写其他字段的编码
function pattern(first: Sample, second?: Sample): Pattern | null {
  if (!first.url || (second && !second.url)) return null
  const url = new URL(first.url)
  if ([...url.searchParams.keys()].some(key => /token|sign|(?:^|[-_])sig$|auth|expires?|policy|key-pair|^x-(amz|goog|oss)-/i.test(key))) return null
  const fields: { index: number; digits: string }[] = []
  const path = url.pathname
  if (/\/(?:token|auth|signature|sig|timestamp|expires?|key)\//i.test(path)) return null
  for (const match of path.matchAll(/(?:^|[/_.-])(?:ep(?:isode)?|part|play|e)?(\d{1,9})(?=[/_.-]|$)/gi)) {
    if (/\/(?:year|season|quality|resolution|width|height|date|time|ts|nonce|hash|code|pwd)$/i.test(path.slice(0, match.index))) continue
    if (!second && /^\/(?:19|20)\d{2}$/.test(match[0]) && path[match.index + match[0].length] === '/') continue
    fields.push({ index: url.origin.length + match.index + match[0].length - match[1].length, digits: match[1] })
  }
  for (const match of url.search.matchAll(/(?:^\?|&)([^&=]+)=(\d{1,9})(?=&|$)/g)) {
    const [, key, digits] = match
    if (/^(?:ts|t|time|timestamp|date|year|season|quality|width|height|resolution|bitrate|speed|version|lang|format|start|end|expires?|key|nonce|hash|code|pwd)$/i.test(key)) continue
    if (!/^(?:ep|episode|ep_?id|episode_id|part|v|id|vid|video_id|chapter|p|page|index|no|number|num|eid)$/i.test(key)) {
      if (!second) return null
      continue
    }
    fields.push({ index: url.origin.length + path.length + match.index + match[0].length - digits.length, digits })
  }
  if (!second && fields.length !== 1) return null
  // 两个样本必须只有一个候选字段变化，前后所有字节都相同
  for (const { index, digits } of fields) {
    const prefix = first.url.slice(0, index)
    const suffix = first.url.slice(index + digits.length)
    const start = Number(digits)
    let width = /^0\d/.test(digits) ? digits.length : 0
    if (!second) return { prefix, suffix, start, width, step: 1 }
    if (!second.url.startsWith(prefix) || !second.url.endsWith(suffix)) continue
    const next = second.url.slice(index, second.url.length - suffix.length)
    if (!/^\d{1,9}$/.test(next)) continue
    const step = (Number(next) - start) / (second.episode - first.episode)
    if (!Number.isInteger(step) || !step) continue
    if (/^0\d/.test(next)) width = Math.max(width, next.length)
    if (String(start).padStart(width, '0') !== digits || String(Number(next)).padStart(width, '0') !== next) continue
    return { prefix, suffix, start, width, step }
  }
  return null
}

function predict(first: Sample, rule: Pattern | null, episode: number): string {
  if (!rule) return ''
  const value = rule.start + (episode - first.episode) * rule.step
  if (!Number.isSafeInteger(value) || value < 0) return ''
  return externalWatchUrl(rule.prefix + String(value).padStart(rule.width, '0') + rule.suffix)
}

export function externalWatchResolver(links: Record<string, string>, inferEarlier = false): (episode: number) => ExternalWatchLink | null {
  if (inferEarlier) return downloadResolver(links)
  return createWatchPreview()(links)
}

interface Segment { first: Sample; rule: Pattern | null; confirmed: boolean }
interface Transition { raw: string; before?: Segment; after: Segment }

function advance(before: Segment | undefined, sample: Sample): Segment {
  if (before?.confirmed) {
    if (sample.url && predict(before.first, before.rule, sample.episode) === sample.url) return before
  } else if (before) {
    const rule = pattern(before.first, sample)
    if (rule) return { first: before.first, rule, confirmed: true }
  }
  return { first: sample, rule: pattern(sample), confirmed: false }
}

// 缓存仅属于当前编辑器，命中条件包含入段状态，恢复或删除起点也会重新分段
export function createWatchPreview() {
  let previous = new Map<number, Transition>()
  return (links: Record<string, string>) => {
    const next = new Map<number, Transition>()
    const segments: Segment[] = []
    // 正整数集号是对象的数组索引键，按集号升序枚举
    for (const [key, raw] of Object.entries(links)) {
      const episode = Number(key)
      if (!/^[1-9]\d*$/.test(key) || episode > EXTERNAL_WATCH_MAX_EPISODES || !raw.trim()) continue
      const before = segments.at(-1)
      const cached = previous.get(episode)
      let after: Segment
      if (cached && cached.raw === raw && cached.before === before) {
        after = cached.after
      } else {
        after = advance(before, { episode, url: externalWatchUrl(raw) })
        // 遇到同一个独立断点后，后续区间的输入状态重新一致
        if (cached?.raw === raw && after.first.episode === episode && cached.after.first.episode === episode) after = cached.after
      }
      next.set(episode, { raw, before, after })
      if (after !== before) {
        if (before && after.first === before.first) segments.pop()
        segments.push(after)
      }
    }
    previous = next
    return resolveSegments(links, segments)
  }
}

function resolveSegments(links: Record<string, string>, segments: Segment[]): (episode: number) => ExternalWatchLink | null {
  return episode => {
    if (!Number.isSafeInteger(episode) || episode < 1) return null
    if (Object.hasOwn(links, episode)) {
      const url = externalWatchUrl(links[episode])
      return url ? { url, kind: 'manual' } : null
    }
    let low = 0
    let high = segments.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (segments[mid].first.episode <= episode) low = mid + 1
      else high = mid
    }
    const segment = segments[low - 1]
    const url = segment && predict(segment.first, segment.rule, episode)
    return url ? { url, kind: 'inferred' } : null
  }
}

function downloadResolver(links: Record<string, string>): (episode: number) => ExternalWatchLink | null {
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
    if (!patternValid) return null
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
