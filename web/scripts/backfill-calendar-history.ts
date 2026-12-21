import { existsSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../server/data-dir'
import { proxyReady } from '../server/http'
import { BGM_HEADERS, HISTORY_START, ON_DEMAND_START, seasonPageUrl, toCalendar, type BgmSubject } from '../server/bgm/calendar-history'

const dir = join(dataDir, 'calendar-seasons')
const stateFile = join(dir, '.history-progress')
const paused = join(dir, '.history-paused')
const done = join(dir, '.history-done')
const keys: string[] = []
for (let year = Number(HISTORY_START.slice(0, 4)); year < Number(ON_DEMAND_START.slice(0, 4)); year++) {
  for (const month of ['01', '04', '07', '10']) keys.push(year + '-' + month)
}
type Progress = { at: number; empty: string[]; key?: string; total?: number; rows?: BgmSubject[] }

function save(state: Progress): void {
  const tmp = stateFile + '.tmp'
  writeFileSync(tmp, JSON.stringify(state))
  renameSync(tmp, stateFile)
}

async function main(): Promise<void> {
  if (existsSync(done) || existsSync(paused)) return
  const state: Progress = existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, 'utf8'))
    : { at: 0, empty: [] }
  const pending = () => keys.filter(k => !state.empty.includes(k) && !existsSync(join(dir, k + '.json')))
  const missing = pending()
  if (process.argv.includes('--dry-run')) {
    console.log('待补季度', missing.length, missing[0], missing.at(-1))
    return
  }
  if (!missing.length) {
    writeFileSync(done, String(Date.now()))
    return
  }
  if (Date.now() - state.at < 3600_000) return
  // 独占标记先于网络请求；崩溃、断电或失败后都必须人工确认才恢复
  writeFileSync(paused, new Date().toISOString(), { flag: 'wx' })
  const key = missing[0]
  const previous = state.key === key ? state.rows ?? [] : []
  const offset = previous.length
  console.log(new Date().toISOString(), key, 'offset', offset)
  state.at = Date.now()
  save(state)
  await proxyReady
  // 复用全局代理，但不走 fetchJson 的传输层重试，单次任务只允许一页
  const response = await fetch(seasonPageUrl(key, offset), {
    headers: BGM_HEADERS, redirect: 'error', signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error('BGM HTTP ' + response.status)
  const page: { total: number; data: BgmSubject[] } = await response.json()
  if (!Number.isSafeInteger(page.total) || page.total < 0 || page.total > 5000 ||
      !Array.isArray(page.data) || page.data.length !== Math.min(50, page.total - offset) ||
      (offset > 0 && page.total !== state.total)) throw new Error('BGM 分页数量异常')
  const rows = previous.concat(page.data)
  if (rows.some(s => !Number.isSafeInteger(s.id) || s.id <= 0 || (s.date && !s.date.startsWith(key))) ||
      new Set(rows.map(s => s.id)).size !== rows.length) throw new Error('BGM 条目重复或月份不符')
  if (rows.length < page.total) {
    save({ at: state.at, empty: state.empty, key, total: page.total, rows })
  } else {
    const data = toCalendar(rows)
    const count = data.reduce((n, d) => n + d.items.length, 0)
    if (count) {
      const target = join(dir, key + '.json')
      const tmp = target + '.' + process.pid + '.tmp'
      writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), data, derived: true }), { flag: 'wx' })
      // 同一季度在请求期间被恢复时，硬链接拒绝覆盖已有快照
      try { linkSync(tmp, target) } finally { unlinkSync(tmp) }
    } else {
      state.empty.push(key)
    }
    save({ at: state.at, empty: state.empty })
    console.log(key, '收录', count, '剩余季度', pending().length)
    if (!pending().length) writeFileSync(done, String(Date.now()))
  }
  unlinkSync(paused)
}

main().catch(error => {
  console.error('周历补录已停止，检查后再恢复', error)
  process.exitCode = 1
})
