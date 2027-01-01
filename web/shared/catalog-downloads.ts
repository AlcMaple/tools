import { EXTERNAL_WATCH_MAX_EPISODES, EXTERNAL_WATCH_MAX_URL_LENGTH, externalWatchResolver, externalWatchUrl } from './external-watch'

export const DOWNLOAD_KINDS = { file: '文件直链', cloud: '网盘分享', magnet: '磁力', torrent: '种子文件', page: '发布页' } as const
export type DownloadKind = keyof typeof DOWNLOAD_KINDS
export type DownloadSource = 'garden' | 'ani' | 'mikan'
export type DownloadGroup = 'season' | 'range' | 'episode' | 'mixed' | 'other'

export interface DownloadLink {
  id: string
  title: string
  kind: DownloadKind
  url: string
  group: DownloadGroup
  first: number | null
  last: number | null
  quality: string
  code?: string
}

export interface Release extends DownloadLink {
  sources: string[]
  pageUrl?: string
  torrentUrl?: string
  shares?: CloudDownload[]
  nameMatch?: boolean
  keywordOnly?: boolean
}

export type DownloadSearch =
  | { mode: 'subject'; suggestions: string[] }
  | { mode: 'names' | 'keywords'; keywords: string[] }

export interface DownloadResults { items: Release[]; more?: boolean; warning?: string; search?: DownloadSearch; loginForKeywordCandidates?: boolean }
export interface EpisodeDownloadPlan { total: number; links: Record<string, string>; infer: boolean }
export interface ManualDownloads { revision: string; links: DownloadLink[]; episodePlan?: EpisodeDownloadPlan | null }
export interface DownloadPanelData extends ManualDownloads { canEdit: boolean; episodes: number; downloadPages?: Record<string, string>; watchTotal?: number }
export interface CloudDownload { url: string; provider: string; code?: string }
export interface EpisodeDownload { episode: number; url: string; inferred: boolean }
export const MAX_DOWNLOAD_EPISODES = EXTERNAL_WATCH_MAX_EPISODES

export function httpsDownloadUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > EXTERNAL_WATCH_MAX_URL_LENGTH) return ''
  const url = externalWatchUrl(value)
  return url.startsWith('https:') ? url : ''
}

export function fileDownloadUrl(value: unknown): string {
  const url = httpsDownloadUrl(value)
  return url && !cloudDownload(url) && !/\.(?:m3u8|mpd)(?:$|[?#&])/i.test(url) ? url : ''
}

const cloudProviders = new Map([
  ['pan.baidu.com', '百度网盘'], ['yun.baidu.com', '百度网盘'], ['pan.quark.cn', '夸克网盘'],
  ['www.alipan.com', '阿里云盘'], ['www.aliyundrive.com', '阿里云盘'], ['drive.uc.cn', 'UC 网盘'],
])

export function downloadCode(value: unknown): string {
  return typeof value === 'string' && /^[a-z0-9]{2,16}$/i.test(value.trim()) ? value.trim() : ''
}

export function cloudDownload(value: unknown, accessCode?: unknown): CloudDownload | null {
  const href = typeof value === 'string' ? externalWatchUrl(value) : ''
  if (!href) return null
  const url = new URL(href)
  const provider = cloudProviders.get(url.hostname)
  if (!provider || url.port || !/^\/s\/[\w-]+\/?$/.test(url.pathname)) return null
  url.protocol = 'https:'
  const code = downloadCode(accessCode) || downloadCode(url.searchParams.get('pwd') ?? url.searchParams.get('code'))
  if (code && provider === '百度网盘') url.searchParams.set('pwd', code)
  return { url: url.href, provider, ...(code ? { code } : {}) }
}

export function cloudDownloadKey(share: CloudDownload): string {
  const url = new URL(share.url)
  return `${share.provider}:${url.pathname.replace(/\/$/, '')}`
}

const episodeParameter = /^(?:episode|ep|episode_id|epid|part)$/i
const signedParameter = /^(?:x-amz-|x-oss-|x-goog-|sig(?:nature)?$|secure$|token$|auth(?:_key|key)?$|expir|key-pair-id|policy$)/i

export function episodeDownloadResolver(plan: EpisodeDownloadPlan): (episode: number) => EpisodeDownload | null {
  const supplied = Object.values(plan.links).filter(value => value.trim()).map(fileDownloadUrl)
  const samples = supplied.filter(Boolean).map(url => new URL(url))
  const staticQuery = (url: URL): string => JSON.stringify([...url.searchParams].filter(([key]) => !episodeParameter.test(key)))
  const canInfer = plan.infer && samples.length >= 2 && samples.length === supplied.length && samples.every(url => !url.hash && staticQuery(url) === staticQuery(samples[0])
    && ![...url.searchParams.keys()].some(key => signedParameter.test(key)))
  const predict = canInfer ? externalWatchResolver(plan.links, true) : null
  return episode => {
    if (!Number.isSafeInteger(episode) || episode < 1 || episode > plan.total) return null
    const exact = plan.links[episode]
    const url = fileDownloadUrl(exact ?? predict?.(episode)?.url)
    return url ? { episode, url, inferred: exact === undefined } : null
  }
}

export function completeEpisodeFiles(manual: ManualDownloads, knownTotal: number): EpisodeDownload[] | null {
  const total = manual.episodePlan?.total ?? knownTotal
  if (!Number.isSafeInteger(total) || total < 2 || total > MAX_DOWNLOAD_EPISODES) return null
  const resolve = manual.episodePlan && episodeDownloadResolver(manual.episodePlan)
  const entries = new Map<number, string>()
  for (const link of manual.links) if (link.kind === 'file' && link.group === 'episode' && link.first && !entries.has(link.first)) {
    const url = fileDownloadUrl(link.url)
    if (url) entries.set(link.first, url)
  }
  const files: EpisodeDownload[] = []
  const seen = new Set<string>()
  for (let episode = 1; episode <= total; episode++) {
    const planned = resolve && resolve(episode)
    const legacy = entries.get(episode)
    const file = planned && !planned.inferred ? planned : legacy ? { episode, url: legacy, inferred: false } : planned
    if (!file || seen.has(file.url)) return null
    seen.add(file.url)
    files.push(file)
  }
  return files
}

export function downloadKeywords(values: readonly string[]): string[] | string {
  const keywords = [...new Set(values.map(value => value.trim()).filter(Boolean))]
  if (!keywords.length) return '请填写关键词'
  if (keywords.length > 16) return '最多可填写 16 个关键词'
  if (keywords.some(word => word.length > 160)) return '每个关键词最多 160 个字符'
  if (keywords.some(word => /\p{Cc}/u.test(word))) return '每行请填写一个关键词'
  if (new URLSearchParams(keywords.map(word => ['keyword', word])).toString().length > 6000) return '关键词太长，请删减后再搜'
  return keywords
}

export function infoHash(value: string): string {
  return value.length > 16384 ? '' : magnetHash(value)
}

export function magnetForCopy(value: string): string {
  // 发布源校验后还会追加 Tracker，复制时整串可能已经超过录入上限
  const hash = magnetHash(value)
  return hash.length === 40 ? `magnet:?xt=urn:btih:${hash}` : value
}

function magnetHash(value: string): string {
  if (!/^magnet:\?/i.test(value)) return ''
  const topics = new URLSearchParams(value.slice(8)).getAll('xt')
  const xt = topics.find(v => /^urn:btih:(?:[a-f\d]{40}|[a-z2-7]{32})$/i.test(v))
  if (!xt) return topics.find(v => /^urn:btmh:1220[a-f\d]{64}$/i.test(v))?.slice(9).toLowerCase() ?? ''
  const hash = xt.slice(9).toUpperCase()
  if (hash.length === 40) return hash.toLowerCase()
  // 动漫花园使用 Base32，其他发布站常用十六进制，两者可能指向同一份种子
  let bits = 0, buffer = 0, hex = ''
  for (const char of hash) {
    buffer = (buffer << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      hex += ((buffer >> bits) & 255).toString(16).padStart(2, '0')
    }
  }
  return hex
}

export function coverageLabel(link: DownloadLink): string {
  if (link.group === 'season') return '整季'
  if (link.group === 'range') return `第 ${link.first}–${link.last} 集`
  if (link.group === 'episode') return `第 ${link.first} 集`
  return link.group === 'mixed' ? '混合收录' : '其他发布'
}
