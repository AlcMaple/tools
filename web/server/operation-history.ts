import { existsSync, statSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackfillCode, CalendarRun, SeasonRun, BackupRun, Daily, IndexRun, Reason } from '../shared/operations'
import { dataDir } from './data-dir'

type History = { calendar: CalendarRun; seasons: SeasonRun; index: IndexRun; covers: Daily; metadata: Daily }
const dir = join(dataDir, 'operations')
type Snapshot = keyof History | 'covers-issues' | 'metadata-issues'
const file = (kind: Snapshot) => join(dir, kind+'.json')
// 5 份汇总、2 份失败跟进和 1 份备份摘要，含固定临时文件最多 16 × 32 KiB
const maxBytes = 32 * 1024
const warned = new Set<string>()
function warnOnce(kind: string, error: unknown) {
  if (warned.has(kind)) return
  warned.add(kind)
  console.error('[后台任务] 摘要读写失败',kind,error)
}

export function readSnapshot(kind: Snapshot): unknown {
  if (!existsSync(file(kind))) return undefined
  if (statSync(file(kind)).size > maxBytes) throw Error('摘要超出大小限制')
  return JSON.parse(readFileSync(file(kind),'utf8'))
}

export function writeSnapshot(kind: Snapshot, data: unknown) {
  const json = JSON.stringify(data)
  if (Buffer.byteLength(json) > maxBytes) throw Error('摘要超出大小限制')
  mkdirSync(dir, {recursive:true})
  const path = file(kind)
  writeFileSync(path+'.tmp',json,{mode:0o600})
  renameSync(path+'.tmp',path)
}

export function history<K extends keyof History>(kind: K): History[K][] {
  try {
    const rows = readSnapshot(kind) as History[K][] | undefined
    return rows?.slice(0,10) ?? []
  } catch (error) {
    warnOnce(kind,error)
    return []
  }
}

function failureKey(r: History[keyof History]) {
  if (!('result' in r) || !['failed','paused','fallback'].includes(r.result)) return null
  return [r.result,r.reason,'key' in r ? r.key : '', 'source' in r ? r.source : ''].join(':')
}

export function recordRun<K extends keyof History>(kind: K, run: History[K]) {
  try {
    const rows = history(kind).filter(item => item.at !== run.at)
    const prev = rows[0]
    const key = failureKey(run)
    if (prev && key && key === failureKey(prev) && 'result' in prev) {
      run = {...run,repeats:(prev.repeats ?? 1)+1}
      rows.shift()
    }
    writeSnapshot(kind,[run,...rows.slice(0,9)])
  } catch (error) {
    warnOnce(kind,error)
  }
}

// 北京自然日汇总；普通进度按分钟合并，失败和对应回执随明细落盘，避免重启后两边数字对不上
const current = new Map<'covers'|'metadata',Daily>()
const pending = new Set<string>()
export function dailyRows(kind:'covers'|'metadata') {
  const row = current.get(kind)
  const rows = history(kind)
  return row ? [row,...rows.filter(r=>r.at!==row.at)].slice(0,10) : rows
}

export function tally(kind:'covers'|'metadata', delta: { noPoster?:boolean; added?:boolean; aliases?:boolean; tags?:boolean; failure?:Reason; code?:BackfillCode; followup?:boolean }, last = Date.now()) {
  const at = Math.floor((last+28800000)/86400000)*86400000-28800000
  let row = current.get(kind)
  const first = row?.at !== at
  if (!row || first) {
    if (row) recordRun(kind,row)
    row = history(kind).find(r=>r.at===at) ?? {at,last,added:0,aliases:0,tags:0,failed:0,reason:null}
    current.set(kind,row)
  }
  row.last = last
  if (delta.noPoster) row.noPoster = (row.noPoster ?? 0) + 1
  if (delta.added) row.added++
  if (delta.aliases) row.aliases++
  if (delta.tags) row.tags++
  if (delta.failure) {
    row.failed++
    row.reason = delta.failure
    row.lastCode = delta.code
    if (delta.code) row.traced = (row.traced ?? 0) + 1
  }
  if (first || delta.code || delta.followup) recordRun(kind,row)
  else if (!pending.has(kind)) {
    pending.add(kind)
    setTimeout(()=>{ pending.delete(kind); recordRun(kind,current.get(kind)!) },60000).unref()
  }
}

export function seasonReason(error: unknown): Reason {
  if (!(error instanceof Error)) return 'other'
  if (/429|rate limited/i.test(error.message)) return 'limited'
  if (/403/.test(error.message)) return 'blocked'
  if (/HTTP 5\d\d/.test(error.message)) return 'upstream'
  return /timeout|超时/i.test(error.name+' '+error.message) ? 'timeout' : 'other'
}

export function backupHistory(path = '/var/lib/mapletools-operations/backup.jsonl'): BackupRun[] | null {
  try {
    if (statSync(path).size > maxBytes) throw Error('备份摘要超出大小限制')
    const rows: BackupRun[] = []
    for (const line of readFileSync(path,'utf8').trim().split('\n')) {
      if (!line) continue
      const {at,duration,bytes,result,stage,repeats} = JSON.parse(line) as BackupRun
      if (![at,duration,bytes].every(n=>Number.isSafeInteger(n) && n>=0) ||
          !['success','failed','running'].includes(result) ||
          !['collect','verify','publish','cleanup','mark','done'].includes(stage)) throw Error('备份摘要格式错误')
      rows.push({at,duration,bytes,stage,repeats:Number.isSafeInteger(repeats)?repeats:1,result:
        result === 'running' && Date.now()-at > 3600000 ? 'unknown' : result})
    }
    return rows.reverse().slice(0,10)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    warnOnce('backup',error)
    return null
  }
}
