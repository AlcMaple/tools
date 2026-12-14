import { load } from 'cheerio'
import { cloudDownload, cloudDownloadKey, infoHash, type CloudDownload, type DownloadResults, type Release } from '../../shared/catalog-downloads'
import { matchesRelease, releaseCoverage, subjectNames, type DownloadSubject } from './match'
import { cachedSource, SourceError } from './source-cache'

const ORIGIN = 'https://mikanani.kas.pub'
const SOURCE = '蜜柑计划'
const PAGE_SIZE = 30

function mikanUrl(raw: string | undefined): URL | null {
  try {
    const url = new URL(raw || '', ORIGIN)
    return url.origin === ORIGIN && !url.username && !url.password ? url : null
  } catch { return null }
}

type MikanRelease = Pick<Release, 'id' | 'kind' | 'title' | 'url' | 'pageUrl' | 'torrentUrl'>

const readSearch = cachedSource(SOURCE, (html): MikanRelease[] => {
  const $ = load(html)
  const rows = $('tr.js-search-results-row')
  if (!rows.length && !/搜索结果|沒有找到|没有找到|无搜索结果/.test($('body').text())) {
    throw new SourceError('蜜柑计划返回的搜索页面格式不正确')
  }
  return rows.toArray().flatMap(row => {
    const $row = $(row)
    const entry = $row.find('a[href^="/Home/Episode/"]').first()
    const detail = mikanUrl(entry.attr('href'))
    const title = entry.text().trim()
    if (!title || !detail || !/^\/Home\/Episode\/[a-f0-9]{40}\/?$/i.test(detail.pathname)) return []
    const magnet = $row.find('.js-magnet, [data-clipboard-text], a[href^="magnet:"]').toArray().flatMap(node =>
      [$(node).attr('href'), $(node).attr('data-clipboard-text'), $(node).attr('data-magnet')]).find((url): url is string => !!url && !!infoHash(url))
    const torrent = $row.find('a[href]').toArray().map(node => mikanUrl($(node).attr('href'))).find(url => url && /^\/Download\/.+\.torrent$/i.test(url.pathname))
    return [{ id: magnet ? infoHash(magnet) : torrent?.href ?? detail.href, title, pageUrl: detail.href,
      kind: magnet ? 'magnet' : torrent ? 'torrent' : 'page', url: magnet ?? torrent?.href ?? detail.href,
      ...(magnet && torrent ? { torrentUrl: torrent.href } : {}) }]
  })
}, 48, 'text/html')

const readShares = cachedSource(SOURCE, (html): CloudDownload[] => {
  const $ = load(html)
  const description = $('.episode-desc').first()
  if (!description.length && !$('a[href^="magnet:"]').length) throw new SourceError('蜜柑计划返回的发布详情格式不正确')
  description.find('script, style').remove()
  description.find('a[href]').each((_index, node) => {
    const share = cloudDownload($(node).attr('href'))
    if (share) $(node).after(` ${share.url} `)
  })
  description.find('br').replaceWith('\n')
  description.find('p, div, li').append('\n')
  const text = description.text()
  const urls = [...text.matchAll(/https?:\/\/[^\s<>"'，。；、）】]+/gi)]
  const shares = new Map<string, CloudDownload>()
  for (const [index, match] of urls.entries()) {
    const url = match[0].replace(/[.,;:)]+$/, '')
    const share = cloudDownload(url)
    if (!share) continue
    const end = match.index + match[0].length
    const nearby = text.slice(end, Math.min(end + 110, urls[index + 1]?.index ?? text.length))
    const code = nearby.match(/(?:提取码|提取碼|访问码|訪問碼|密码|密碼)\s*[:：]?\s*([a-z0-9]{2,16})(?![a-z0-9])/i)?.[1]
    const entry = share.code ? share : cloudDownload(url, code)!
    const key = cloudDownloadKey(entry)
    if (!shares.get(key)?.code) shares.set(key, entry)
  }
  return [...shares.values()].slice(0, 12)
}, 128, 'text/html')

export async function findMikan(subject: DownloadSubject, page: number, notices: Set<string>): Promise<DownloadResults> {
  const names = subjectNames(subject)
  if (!names.length) return { items: [] }
  const matches = new Map<string, Release>()
  for (const name of names.slice(0, 2)) {
    const url = new URL('/Home/Search', ORIGIN)
    url.searchParams.set('searchstr', name)
    for (const raw of await readSearch(url.href, notices)) {
      const coverage = releaseCoverage(raw.title, subject.item.eps)
      if (coverage.group === 'mixed' || !matchesRelease(subject, raw.title, [], false) || matches.has(raw.id)) continue
      matches.set(raw.id, { ...raw, ...coverage, quality: '', nameMatch: true, sources: ['mikan'] })
    }
    if (matches.size || notices.size) break
  }
  const ranked = [...matches.values()].sort((a, b) => (b.last ?? 0) - (b.first ?? 0) - ((a.last ?? 0) - (a.first ?? 0)))
  const items = ranked.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  for (const item of items.slice(0, 3)) {
    try {
      if (item.pageUrl) item.shares = await readShares(item.pageUrl, notices)
    } catch (error) {
      if (!(error instanceof SourceError)) throw error
      notices.add(error.message)
      break
    }
  }
  return { items, more: ranked.length > page * PAGE_SIZE }
}
