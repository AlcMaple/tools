import { recordRun, seasonReason } from '../server/operation-history'
import type { SeasonRun } from '../shared/operations'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../server/data-dir'
import { proxyReady } from '../server/http'
import {
  BGM_HEADERS,
  earlySeasonKeys,
  listSeasons,
  ON_DEMAND_START,
  parseSeasonPage,
  SEASON_FETCH_TIMEOUT_MS,
  seasonPageUrl,
  toCalendar,
  validateSeasonRows,
  writeSeasonExclusive,
  type BgmSubject,
} from '../server/bgm/calendar-history'

export type BackfillScope = 'all' | 'early' | 'modern'

interface Progress {
  at: number
  empty: string[]
  key?: string
  total?: number
  rows?: BgmSubject[]
}

export interface BackfillOptions {
  defaultScope: BackfillScope
  failWhenPaused: boolean
  argv?: string[]
}

const dir = join(dataDir, 'calendar-seasons')
const stateFile = join(dir, '.history-progress')
const pausedFile = join(dir, '.history-paused')
const doneFile = join(dir, '.history-done')

function numArg(argv: string[], name: string, fallback: number, min = 0): number {
  const i = argv.indexOf(name)
  if (i < 0) return fallback
  const n = Number(argv[i + 1])
  if (!Number.isFinite(n) || n < min) throw new Error(`参数 ${name} 无效：${argv[i + 1] ?? ''}`)
  return n
}

function readProgress(): Progress {
  if (!existsSync(stateFile)) return { at: 0, empty: [] }
  const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<Progress>
  return {
    at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : 0,
    empty: Array.isArray(raw.empty) ? raw.empty.filter((v): v is string => typeof v === 'string') : [],
    key: typeof raw.key === 'string' ? raw.key : undefined,
    total: typeof raw.total === 'number' ? raw.total : undefined,
    rows: Array.isArray(raw.rows) ? raw.rows : undefined,
  }
}

function saveProgress(state: Progress): void {
  const tmp = `${stateFile}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state))
  renameSync(tmp, stateFile)
}

// 基准值上下浮动 15%，避免请求踩着固定节拍触发限流
const jitter = (ms: number): number => Math.round(ms * (0.85 + Math.random() * 0.3))
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function resolveScope(argv: string[], fallback: BackfillScope): BackfillScope {
  if (argv.includes('--early-only')) return 'early'
  if (argv.includes('--modern-only')) return 'modern'
  if (argv.includes('--all')) return 'all'
  return fallback
}

export async function runSeasonBackfill(opts: BackfillOptions): Promise<void> {
  const argv = opts.argv ?? process.argv.slice(2)
  const dryRun = argv.includes('--dry-run')
  const resume = argv.includes('--resume')
  const limit = numArg(argv, '--limit', Infinity, 1)
  const pageGapMs = numArg(argv, '--page-gap', 2500, 0)
  const seasonGapMs = numArg(argv, '--season-gap', 10_000, 0)
  const timeoutMs = numArg(argv, '--timeout', SEASON_FETCH_TIMEOUT_MS, 1000)
  const scope = resolveScope(argv, opts.defaultScope)

  mkdirSync(dir, { recursive: true })
  let state = readProgress()
  const earlyAll = earlySeasonKeys()
  const earlyPending = (empty: string[]): string[] =>
    earlyAll.filter((k) => !empty.includes(k) && !existsSync(join(dir, `${k}.json`)))
  const modernPending = (): string[] =>
    listSeasons().filter((s) => s.key >= ON_DEMAND_START && s.count === null && !s.current).map((s) => s.key)

  const collectPending = (empty: string[]): string[] => {
    const early = scope === 'modern' ? [] : earlyPending(empty)
    const modern = scope === 'early' ? [] : modernPending()
    const combined = [...modern, ...early]
    if (state.key && combined.includes(state.key) && combined[0] !== state.key) {
      return [state.key, ...combined.filter((k) => k !== state.key)]
    }
    return combined
  }

  const missing = collectPending(state.empty)

  if (dryRun) {
    if (existsSync(pausedFile)) {
      console.log('当前已暂停:', readFileSync(pausedFile, 'utf8').trim() || '.history-paused')
    }
    if (scope === 'early' && existsSync(doneFile)) {
      console.log('1963–2012 早期周历已全部补录完成')
      return
    }
    if (!missing.length) {
      console.log('没有待补录的季度')
      return
    }
    console.log('待补季度', missing.length, missing[0], missing.at(-1))
    return
  }

  if (scope === 'early' && existsSync(doneFile)) return

  if (existsSync(pausedFile)) {
    if (resume) {
      unlinkSync(pausedFile)
      console.log('已移除暂停标记，继续补录')
    } else if (opts.failWhenPaused) {
      const reason = readFileSync(pausedFile, 'utf8').trim()
      console.error(`存在暂停标记（${reason || pausedFile}），请先确认 BGM 连通与限流状态后使用 --resume 或删除 .history-paused`)
      process.exitCode = 1
      return
    } else {
      return
    }
  }

  if (!missing.length) {
    if (scope !== 'modern' && !earlyPending(state.empty).length && !existsSync(doneFile)) {
      writeFileSync(doneFile, String(Date.now()))
    }
    if (opts.failWhenPaused) console.log('所有待补季度都已收录，没有要做的。')
    return
  }

  // 独占标记先于网络请求：崩溃、断电或中途失败都会保留标记，避免无人值守自动重打限流窗口
  try {
    writeFileSync(pausedFile, `${new Date().toISOString()}\n`, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      if (opts.failWhenPaused) {
        console.error('已有补录任务正在运行或处于暂停状态，未重复启动')
        process.exitCode = 1
      }
      return
    }
    throw error
  }

  let completedCleanly = false
  let activeKey = missing[0]
  let activeOffset = state.key === activeKey ? (state.rows?.length ?? 0) : 0

  const at = Date.now()
  let completed = 0
  function report(result: SeasonRun['result'], reason: SeasonRun['reason'] = null) {
    recordRun('seasons', { at, duration: Date.now()-at, key: activeKey, offset: activeOffset, completed,
      source: opts.failWhenPaused ? 'warm' : 'batch', result, reason })
  }
  try {
    report('running')
    await proxyReady
    const batch = missing.slice(0, limit)
    for (let i = 0; i < batch.length; i++) {
      const key = batch[i]
      let rows = state.key === key && Array.isArray(state.rows) ? [...state.rows] : []
      let expectedTotal = state.key === key && typeof state.total === 'number' ? state.total : undefined
      for (;;) {
        const offset = rows.length
        activeKey = key
        activeOffset = offset
        console.log(new Date().toISOString(), key, 'offset', offset)
        report('running')
        state.at = Date.now()
        // 复用全局代理，但不走传输层自动重试；限流 / 5xx / 超时立刻停下，由人工确认后再恢复
        const response = await fetch(seasonPageUrl(key, offset), {
          headers: BGM_HEADERS,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) throw new Error('BGM HTTP ' + response.status)
        const page = parseSeasonPage(await response.json(), offset, expectedTotal)
        expectedTotal = page.total
        rows = validateSeasonRows(key, rows.concat(page.data))
        if (rows.length < page.total) {
          state = { at: state.at, empty: state.empty, key, total: page.total, rows }
          saveProgress(state)
          if (pageGapMs > 0) await sleep(jitter(pageGapMs))
        } else {
          const data = toCalendar(rows)
          const count = data.reduce((n, d) => n + d.items.length, 0)
          if (count > 0) {
            writeSeasonExclusive(key, data)
          } else if (key < ON_DEMAND_START) {
            if (!state.empty.includes(key)) state.empty.push(key)
          } else {
            throw new Error('BGM 里这一季没有查到番剧')
          }
          state = { at: state.at, empty: state.empty }
          saveProgress(state)
          completed++
          activeOffset = rows.length
          report('running')
          console.log(key, '收录', count, '剩余早期季度', earlyPending(state.empty).length)
          break
        }
      }
      if (i + 1 < batch.length && seasonGapMs > 0) await sleep(jitter(seasonGapMs))
    }
    if (scope !== 'modern' && !earlyPending(state.empty).length && !existsSync(doneFile)) {
      writeFileSync(doneFile, String(Date.now()))
    }
    completedCleanly = true
    report('finished')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try {
      writeFileSync(pausedFile, `${new Date().toISOString()} ${activeKey} offset=${activeOffset} ${message}\n`)
    } catch { /* 保留原有暂停标记即可 */ }
    report('paused', seasonReason(error))
    console.error('周历补录已停止，检查后再恢复', error)
    process.exitCode = 1
  } finally {
    if (completedCleanly && existsSync(pausedFile)) unlinkSync(pausedFile)
  }
}
