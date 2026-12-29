import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isArchiveId } from '../shared/archive-id'
import { dataDir } from './data-dir'
import { earlySeasonKeys } from './bgm/calendar-history'
import { history, backupHistory, dailyRows } from './operation-history'
import { issueHistory } from './backfill-diagnostics'
import type { Operations } from '../shared/operations'
import { calendarOperations } from './bgm/calendar'
import { coverOperations, trackCatalog } from './bgm/catalog'
import { indexStatus, isProtectedAnime } from './bgm/anime-index'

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

function backfillReports() {
  const covers = issueHistory('covers')
  const metadata = issueHistory('metadata')
  // 只读公开索引，不用用户在手帐里改过的名字，也不为补标题回源
  const ids = new Set([...covers.items, ...metadata.items].map(row => row.bgmId))
  const catalog = trackCatalog([...ids])
  const report = (history: typeof covers) => ({
    ...history,
    items: history.items.filter(row => !isArchiveId(row.bgmId)).map(row => {
      const item = catalog.get(row.bgmId)
      const visible = item && !item.adult && !isProtectedAnime(row.bgmId)
      const name = visible ? item.name_cn || item.name : ''
      // 周更后可能退出维护范围，旧的复查时间不再有效
      const eligibleAt = row.source === 'catalog' && !visible ? null : row.eligibleAt
      return { ...row, eligibleAt, title: (name || '').replace(/\s+/g, ' ').trim().slice(0, 120) }
    }),
  })
  return { covers: report(covers), metadata: report(metadata) }
}

export function operations(): Operations {
  const at = Date.now()
  return {
    at, metadata: dailyRows('metadata'), coverDays: dailyRows('covers'), indexRuns: history('index'), issues: backfillReports(),
    seasons: seasonStatus(), backups: backupHistory(),
    ...calendarOperations(), covers: coverOperations(), index: indexStatus(),
  }
}
