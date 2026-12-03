import { BASE_URL, GIRIGIRI_API_MAX_BYTES, GIRIGIRI_API_TIMEOUT_MS, GirigiriClient, GirigiriError, detailPageUrl, episodePageUrl, isGirigiriId } from '../../../web/shared/girigiri-next'
import { DESKTOP_USER_AGENT } from '../shared/download-types'
import { netRequest } from '../shared/net-request'

export const BASE_DOMAIN = BASE_URL

const client = new GirigiriClient(async url => {
  const response = await netRequest(url, {
    headers: { 'User-Agent': DESKTOP_USER_AGENT, Accept: 'application/json', Referer: `${BASE_DOMAIN}/` },
    timeoutMs: GIRIGIRI_API_TIMEOUT_MS,
    maxBytes: GIRIGIRI_API_MAX_BYTES,
    redirect: 'manual',
  })
  return { status: response.status, body: response.body.toString('utf8') }
})

export interface GiriSearchResult {
  title: string
  cover: string
  year: string
  region: string
  play_url: string
}

export interface GiriEpisode { idx: number; name: string; url: string }
export interface GiriSource { name: string; episodes: GiriEpisode[] }
export interface GiriWatchInfo { title: string; sources: GiriSource[]; episodes: GiriEpisode[] }

const PAGE_HOSTS = new Set(['ani.girigirilove.com', 'bg.girigirilove.com', 'girigirilove.com', 'www.girigirilove.com'])

function invalidPage(): never {
  throw new GirigiriError('Girigiri 地址无效，请重新选择片源', 'GIRIGIRI_ID_INVALID')
}

function pageUrl(value: string): URL {
  let url: URL
  try { url = new URL(value, BASE_DOMAIN) } catch { return invalidPage() }
  if (!['https:', 'http:'].includes(url.protocol) || !PAGE_HOSTS.has(url.hostname) || url.port || url.username || url.password) invalidPage()
  return url
}

function pageId(path: string): string {
  const next = path.match(/^\/(?:detail|play)\/([1-9]\d*)\/?$/i)
  const legacy = path.match(/^\/(?:watch\/|play)?(GV[1-9]\d*)(?:-\d+-\d+)?(?:\/|\.html)?$/i)
  const id = next ? `GV${next[1]}` : legacy?.[1].toUpperCase()
  if (!id || !isGirigiriId(id)) invalidPage()
  return id
}

export async function getCaptcha(): Promise<{ image_b64: string }> {
  throw new Error('Girigiri 新版搜索无需图片验证码')
}

export async function verifyCaptcha(_code: string): Promise<{ success: boolean }> {
  throw new Error('Girigiri 新版搜索无需图片验证码，请重新搜索')
}

export async function search(keyword: string): Promise<GiriSearchResult[]> {
  const clean = typeof keyword === 'string' ? keyword.trim() : ''
  if (!clean || clean.length > 100) throw new Error('请输入 1–100 字的 Girigiri 搜索词')
  return (await client.searchAll(clean)).map(hit => ({
    title: hit.girigiriName,
    cover: hit.cover,
    year: hit.year,
    region: hit.area,
    play_url: detailPageUrl(hit.girigiriId),
  }))
}

export async function watch(playUrl: string): Promise<GiriWatchInfo> {
  const id = isGirigiriId(playUrl) ? playUrl.toUpperCase() : pageId(pageUrl(playUrl).pathname)
  const detail = await client.getDetail(id)
  const sources = detail.sources.flatMap(source => {
    const numbered = new Map<number, GiriEpisode>()
    for (const episode of source.episodes) {
      if (episode.number === null || !episode.url || numbered.has(episode.number)) continue
      numbered.set(episode.number, {
        idx: episode.number, name: episode.name, url: episodePageUrl(id, source.sourceIndex, episode.episodeIndex),
      })
    }
    const episodes = [...numbered.values()].sort((a, b) => a.idx - b.idx)
    return episodes.length ? [{ name: source.name, episodes }] : []
  })
  if (!sources.length) throw new GirigiriError('Girigiri 没有可播放的集数', 'GIRIGIRI_EPISODE_NOT_FOUND')
  return { title: detail.title, sources, episodes: sources[0].episodes }
}

export async function resolveEpPlayUrl(epPageUrl: string, forceRefresh = false, episodeNumber?: number): Promise<string> {
  const page = pageUrl(epPageUrl)
  const id = pageId(page.pathname)
  const legacy = page.pathname.match(/^\/playGV\d+-([1-9]\d*)-([1-9]\d*)(?:\/|\.html)?$/i)
  const readIndex = (key: string): number => {
    const value = page.searchParams.get(key)
    return value !== null && /^\d+$/.test(value) ? Number(value) : NaN
  }
  const sourceIndex = legacy ? Number(legacy[1]) - 1 : readIndex('sourceIndex')
  const episodeIndex = legacy ? Number(legacy[2]) - 1 : readIndex('episodeIndex')
  if (!Number.isSafeInteger(sourceIndex) || !Number.isSafeInteger(episodeIndex)) invalidPage()
  const detail = await client.getDetail(id, forceRefresh)
  const source = detail.sources.find(item => item.sourceIndex === sourceIndex)
  const episode = episodeNumber === undefined
    ? source?.episodes.find(item => item.episodeIndex === episodeIndex)
    : source?.episodes.find(item => item.number === episodeNumber)
  if (!episode?.url) throw new GirigiriError('Girigiri 这条线路没有可用的播放地址', 'GIRIGIRI_EPISODE_NOT_FOUND')
  return episode.url
}
