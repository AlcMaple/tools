import { bgmDisplayPath } from '../../shared/cover-image'
import { history, recordRun, seasonReason } from '../operation-history'
import type { CalendarRun } from '../../shared/operations'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../data-dir'
import { fetchJson } from '../http'
import { reserveCalendarRequest, type CalendarRequester } from './calendar-quota'
import { applySchedule } from './schedule'
import { recordSeason, seasonKeyOf } from './calendar-history'
import { getBgmCover } from './cover-proxy'

const CALENDAR_URL = 'https://api.bgm.tv/calendar'

// BGM 官方要求第三方调 api.bgm.tv **老实自报家门**（别用浏览器伪装 UA，那样更易被风控）。
const BGM_HEADERS = {
  'User-Agent': 'MapleTools-Web/0.1 (https://github.com/AlcMaple/tools)',
  Accept: 'application/json',
}

export interface CalendarItem {
  id: number
  name: string
  name_cn: string
  url: string
  cover: string
  weekly?: { start: number; end?: number }
  airDate: string
  episodes: number
  score: number
}

export interface CalendarWeekday {
  id: number
  label: string
  items: CalendarItem[]
}

// 图片 / 链接一律升到 https —— 网页版跑在 https 下，BGM 返回的 http 资源会被浏览器当
// 「混合内容」拦掉。app 是 Electron 没这问题，这是网页版独有的一处适配。
function toHttps(u: string): string {
  return u.replace(/^http:\/\//, 'https://')
}

/**
 * 封面 URL —— 走 BGM 图床的实时缩放接口 `/r/<宽>/pic/...`（底图就是 large）。
 *
 * **宽度只认白名单 {100, 200, 400, 600, 800, 1200}，填别的一律 HTTP 400 拿到空图** ——
 * 想调清晰度只能在这几档里挑，别写 480 这种看着合理的数。
 *
 * 取 400（400×563，53KB）：卡片约 220px，视网膜 2 倍 = 440 物理像素，400 基本 1:1。
 * 之前取周历自带的 `images.common`，注释说「≈200px」其实只有 **150×211**，铺进 440 物理
 * 像素要放大 3 倍 —— 那就是封面糊的原因。而周历那套老式路径没有中间档：common 之上
 * 直接跳到 large（2081×2928、916KB），只能另走 /r/ 接口。
 */
export function coverUrl(images: Record<string, string>): string {
  // 从 large 的路径拼 /r/<宽>/ —— large 一定是 /pic/cover/l/... 这种原图路径
  const m = (images.large ?? '').match(/^https?:\/\/[^/]+(\/pic\/.+)$/)
  if (m) return `https://lain.bgm.tv${bgmDisplayPath(m[1])}`
  // large 缺失（极少）→ 退回老式档位，糊也比没有强
  return toHttps(images.common || images.medium || images.grid || '')
}

function parseCalendar(raw: unknown): CalendarWeekday[] {
  if (!Array.isArray(raw)) return []
  return raw.map((entry, idx) => {
    const e = entry as Record<string, unknown>
    const weekday = (e.weekday as Record<string, unknown>) ?? {}
    const id = typeof weekday.id === 'number' ? weekday.id : idx + 1
    const label =
      (typeof weekday.cn === 'string' && weekday.cn) ||
      (typeof weekday.en === 'string' && weekday.en) ||
      `周 ${id}`

    const itemsRaw = Array.isArray(e.items) ? e.items : []
    const items: CalendarItem[] = itemsRaw.map((iRaw) => {
      const i = iRaw as Record<string, unknown>
      const images = (i.images as Record<string, string>) ?? {}
      const rating = (i.rating as Record<string, unknown>) ?? {}
      return {
        id: typeof i.id === 'number' ? i.id : 0,
        name: String(i.name ?? ''),
        name_cn: String(i.name_cn ?? ''),
        // BGM 返回的 url 不是页面必须的事实；用数字 id 生成固定官方链接，避免上游 / 缓存
        // 中出现 javascript: 等危险协议后被前端当成 href。
        url: typeof i.id === 'number' && i.id > 0 ? `https://bgm.tv/subject/${i.id}` : '',
        cover: coverUrl(images),
        airDate: String(i.air_date ?? ''),
        episodes: typeof i.eps === 'number' ? i.eps : 0,
        score: typeof rating.score === 'number' ? rating.score : 0,
      }
    })

    return { id, label, items }
  })
}

// 本季内 BGM 会陆续补番、改星期，往期快照也靠这里的刷新续写，所以按周更新；强制刷新走 force。
const TTL_MS = 7 * 24 * 60 * 60 * 1000

type CacheEntry = { data: CalendarWeekday[]; at: number; scheduleWarning?: string }
let cache: CacheEntry | null = null

// 缓存落盘 —— 内存缓存跟进程同生死，而重启是家常便饭（每次上线都得重启一次），
// 于是「7 天 TTL」实际是「7 天或到下次重启为止」，等于没有。落盘后重启也还在。
const CACHE_FILE = join(dataDir, 'calendar-cache.json')

function readDisk(): CacheEntry | null {
  try {
    const raw = JSON.parse(readFileSync(CACHE_FILE, 'utf8')) as Partial<CacheEntry>
    // 校验后再用 —— 手改坏 / 写了一半的文件不能当有效缓存，否则把坏数据当好的返回
    if (!Array.isArray(raw.data) || raw.data.length === 0) return null
    if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null
    return { data: raw.data, at: raw.at, scheduleWarning: raw.scheduleWarning }
  } catch {
    return null // 文件不存在 / 坏了 / 读不动 —— 当没缓存，下次 fetch 会重写
  }
}

function writeDisk(entry: CacheEntry): void {
  try {
    // 先写临时文件再 rename：直接覆盖会在崩溃 / 满盘时留下半个 JSON，
    // 之后每次启动都读到坏文件。同分区 rename 是原子的，要么旧的要么新的。
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(entry))
    renameSync(tmp, CACHE_FILE)
  } catch {
    /* 落盘失败不影响功能，内存缓存照常工作 */
  }
}

export interface CalendarResult {
  data: CalendarWeekday[]
  updatedAt: number
  scheduleWarning?: string
  fromCache: boolean
}

export interface CalendarMetadata {
  weekday: number
  airDate: string
  cover: string
}

const countTitles = (days: CalendarWeekday[]) => new Set(days.flatMap(day => day.items.map(item => item.id))).size

export function calendarOperations() {
  const entry = cache ?? readDisk()
  return {
    calendar: entry ? { updated: entry.at, expires: entry.at + TTL_MS, count: countTitles(entry.data), warning: !!entry.scheduleWarning } : null,
    refreshing: !!refresh,
    runs: history('calendar'),
  }
}

// 回到前台时即使周历已过期也只读本地快照
export function cachedCalendar(): CalendarResult | null {
  const entry = cache ?? readDisk()
  return entry ? { data: entry.data, updatedAt: entry.at, scheduleWarning: entry.scheduleWarning, fromCache: true } : null
}

export async function getCalendar(requester?: CalendarRequester, source: CalendarRun['source'] = 'calendar'): Promise<CalendarResult> {
  if (!cache) {
    cache = readDisk()
    // 接入往期功能之前就已落盘的周历，也补进它所属季度的快照。放在这里而不是 readDisk：
    // Agent 走 readDisk 只读，不能因此写盘。内容没变不会重复写。
    if (cache) recordSeason(cache.data, cache.at)
  }

  const force = !!requester
  if (!force && cache && Date.now() - cache.at < TTL_MS) {
    return { data: cache.data, updatedAt: cache.at, scheduleWarning: cache.scheduleWarning, fromCache: true }
  }
  if (!refresh) {
    const at = Date.now()
    if (!reserveCalendarRequest(requester, cache?.at ?? 0, at)) {
      const saved = cachedCalendar()
      if (saved) return saved
      throw new Error('周历暂时没有可用数据')
    }
    const previous = cache && new Set(cache.data.flatMap(day=>day.items.map(item=>item.id)))
    const trigger = force ? 'force' : cache ? 'expired' : 'empty'
    function record(result: CalendarRun['result'], count: number | null, reason: CalendarRun['reason'] = null) {
      const added = previous && cache && (result === 'updated' || result === 'partial')
        ? new Set(cache.data.flatMap(day=>day.items.map(item=>item.id)).filter(id=>!previous.has(id))).size : undefined
      recordRun('calendar', { at, trigger, source, result, count, added, reason, duration: Date.now() - at })
    }
    refresh = refreshCalendar().then(result => {
      record(result.fromCache ? 'fallback' : result.scheduleWarning ? 'partial' : 'updated', countTitles(result.data))
      return result
    }, error => {
      record('failed', null, seasonReason(error))
      throw error
    }).finally(() => { refresh = undefined })
  }
  return refresh
}

let refresh: Promise<CalendarResult> | undefined

let calendarWarming = false

async function warmCalendarCovers(days: CalendarWeekday[]): Promise<void> {
  if (calendarWarming || process.env.NODE_ENV === 'test' || process.env.CATALOG_COVER_BACKFILL === '0') return
  calendarWarming = true
  try {
    const paths = new Set<string>()
    for (const day of days) {
      for (const item of day.items) {
        try {
          const url = new URL(item.cover)
          if (url.hostname === 'lain.bgm.tv' && /^\/(?:r\/\d{2,4}\/)?pic\//.test(url.pathname)) {
            paths.add(bgmDisplayPath(url.pathname))
          }
        } catch { /* ignore invalid url */ }
      }
    }
    for (const path of paths) {
      try {
        await getBgmCover(path, 'low')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/rate limited|queue full/.test(message)) break
      }
    }
  } finally {
    calendarWarming = false
  }
}

async function refreshCalendar(): Promise<CalendarResult> {
  const raw = await fetchJson(CALENDAR_URL, { headers: BGM_HEADERS, timeoutMs: 10000, retryTransient: false })
  const data = parseCalendar(raw)
  if (data.length > 0) {
    const at = Date.now()
    const [year, month] = seasonKeyOf(at).split('-').map(Number)
    const keys = [seasonKeyOf(at), seasonKeyOf(Date.UTC(year, month - 2, 15))]
    const failed: string[] = []
    const rows = await Promise.all(keys.map(async key => {
      try {
        const url = 'https://raw.githubusercontent.com/bangumi-data/bangumi-data/master/data/items/' + key.replace('-', '/') + '.json'
        const list = await fetchJson(url, { timeoutMs: 8000 })
        if (!Array.isArray(list) || !list.length) throw new Error('季度排期为空')
        return list
      } catch (error) {
        console.warn('[calendar] 放送排期读取失败', key, error)
        failed.push(key)
        return []
      }
    }))
    applySchedule(data, rows.flat())
    const scheduleWarning = failed.length ? failed.join('、') + ' 放送时间更新失败' : undefined
    cache = { data, at, scheduleWarning }
    writeDisk(cache)
    recordSeason(data, cache.at)
    void warmCalendarCovers(data)
    return { data, updatedAt: cache.at, scheduleWarning: cache.scheduleWarning, fromCache: false }
  }
  // BGM 返回空数组 —— 有旧缓存就退回旧的（不抛，是 BGM 那边的问题），否则抛
  if (cache) return { data: cache.data, updatedAt: cache.at, scheduleWarning: '周历更新为空，显示上次排片', fromCache: true }
  throw new Error('BGM 周历为空且无缓存')
}

/**
 * 追番同步的旧数据回填视图。复用同一份 7 天落盘缓存，不额外请求 BGM；
 * 若缓存过期，getCalendar 自己按既有规则刷新 / 回退。
 */
export async function getCalendarMetadata(): Promise<Map<number, CalendarMetadata>> {
  const result = await getCalendar(undefined, 'tracks')
  const map = new Map<number, CalendarMetadata>()
  for (const day of result.data) {
    for (const item of day.items) {
      if (!item.id) continue
      map.set(item.id, {
        weekday: day.id,
        airDate: item.airDate,
        cover: item.cover,
      })
    }
  }
  return map
}

// Agent 只读取已有缓存，不调用 getCalendar，不刷新或写盘。
export function readCalendarSnapshot():{data:CalendarWeekday[];updatedAt:number}|null{
  const entry=cache??readDisk();return entry?{data:structuredClone(entry.data),updatedAt:entry.at}:null
}
