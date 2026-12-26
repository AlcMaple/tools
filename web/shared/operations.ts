export type Reason = 'limited' | 'blocked' | 'upstream' | 'timeout' | 'other'
export type Daily = { at:number; last:number; added:number; aliases:number; tags:number; failed:number; reason:Reason|null }
export type IndexRun = { at:number; duration:number; added:number; count:number; result:'failed'|'finished'; reason:Reason|null; repeats?:number }

export interface CalendarRun {
  added?: number
  repeats?: number
  reason?: Reason | null
  at: number
  duration: number
  trigger: 'force' | 'expired' | 'empty'
  source: 'calendar' | 'tracks'
  result: 'updated' | 'partial' | 'fallback' | 'failed'
  count: number | null
}

export interface Operations {
  at: number
  metadata: Daily[]
  coverDays: Daily[]
  indexRuns: IndexRun[]
  calendar: { updated: number; expires: number; count: number; warning: boolean } | null
  refreshing: boolean
  runs: CalendarRun[]
  seasons: { total: number; saved: number; empty: number; done: boolean; guarded: boolean; runs: SeasonRun[] } | null
  backups: BackupRun[] | null
  index: { ready: boolean; count: number; builtAt: number }
  covers: { state: 'disabled' | 'running' | 'scheduled' | 'paused' | 'idle'; next: number | null; count: number; unchecked: number | null; checked: number | null }
}

export type SeasonRun = {
  at: number; duration: number; key: string; offset: number; completed: number
  result: 'running' | 'finished' | 'paused' | 'failed' | 'interrupted'
  reason: Reason | null; repeats?: number
  source: 'batch' | 'warm'
}
export type BackupRun = {
  repeats?: number; at: number; duration: number; bytes: number
  result: 'success' | 'failed' | 'running' | 'unknown'
  stage: 'collect' | 'verify' | 'publish' | 'cleanup' | 'mark' | 'done'
}
