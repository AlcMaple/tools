import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './data-dir'
import { earlySeasonKeys } from './bgm/calendar-history'
import { history, backupHistory, dailyRows } from './operation-history'
import type { Operations } from '../shared/operations'
import { calendarOperations } from './bgm/calendar'
import { coverOperations } from './bgm/catalog'
import { indexStatus } from './bgm/anime-index'

function seasonStatus(): Operations['seasons'] {
  const dir = join(dataDir,'calendar-seasons')
  try {
    const files = new Set(readdirSync(dir))
    const progress = join(dir,'.history-progress')
    const empty = new Set<string>(existsSync(progress) ? JSON.parse(readFileSync(progress,'utf8')).empty : [])
    const keys = earlySeasonKeys()
    const saved = keys.filter(k=>files.has(k+'.json')).length
    const guarded = files.has('.history-paused')
    const runs = history('seasons')
    for (const [i,run] of runs.entries()) {
      if (run.result === 'running' && (i > 0 || !guarded || Date.now()-run.at-run.duration > 300000)) run.result = 'interrupted'
    }
    return {
      total:keys.length, saved, empty:keys.filter(k=>empty.has(k) && !files.has(k+'.json')).length,
      guarded, done:files.has('.history-done'),
      runs,
    }
  } catch (error) {
    console.error('[operations] 读取季度进度失败',error)
    return null
  }
}

export function operations(): Operations {
  const at = Date.now()
  return {
    at, metadata: dailyRows('metadata'), coverDays: dailyRows('covers'), indexRuns: history('index'),
    seasons: seasonStatus(), backups: backupHistory(),
    ...calendarOperations(), covers: coverOperations(), index: indexStatus(),
  }
}
