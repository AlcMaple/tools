export type Reason = 'limited' | 'blocked' | 'upstream' | 'timeout' | 'other'
export type Daily = {
  at:number; last:number; added:number; aliases:number; tags:number; failed:number; reason:Reason|null
  noPoster?: number; traced?: number; lastCode?: BackfillCode
}

export const failureMessages = {
  TIMEOUT: '请求超时', ETIMEDOUT: '连接超时', UND_ERR_CONNECT_TIMEOUT: '连接超时',
  UND_ERR_HEADERS_TIMEOUT: '等待响应头超时', UND_ERR_BODY_TIMEOUT: '接收数据超时',
  ECONNRESET: '连接被重置', ECONNREFUSED: '连接被拒绝', UND_ERR_SOCKET: '连接中断',
  EAI_AGAIN: '域名解析暂时失败', ENOTFOUND: '找不到域名', ENETUNREACH: '网络不可达',
  NETWORK: '网络连接失败', ABORTED: '请求已中止', COOLDOWN: '限流冷却中，未发出请求',
  QUEUE_FULL: '队列已满，未发出请求', INVALID_SUBJECT: '条目数据异常', INVALID_JSON: '返回的条目数据无法解析',
  INVALID_URL: '封面地址格式有误', IMAGE_TYPE: '返回的图片格式不受支持',
  IMAGE_SIZE: '图片超过 8 MiB', EMPTY_IMAGE: '图片内容为空', INVALID_IMAGE: '图片校验失败',
  ENOSPC: '磁盘空间不足', EACCES: '文件访问被拒绝', EROFS: '存储目录为只读',
  ENOENT: '文件或目录不存在', SQLITE_BUSY: '数据库正忙', SQLITE_FULL: '数据库空间不足',
  SQLITE_READONLY: '数据库为只读', SQLITE_CONSTRAINT: '数据约束冲突', SQLITE_IOERR: '数据库读写失败',
  PROTECTED: '条目已暂停在线回填', UNKNOWN: '未识别的异常，请按时间和条目编号查服务端日志',
  LEGACY: '旧记录仅标记了封面检查失败，未保存具体原因',
}
export type BackfillCode = keyof typeof failureMessages | `HTTP ${number}`
export type BackfillSource = 'catalog' | 'detail' | 'import'
export type BackfillStage = 'subject' | 'image' | 'save' | 'legacy'
export type BackfillResult = 'cover' | 'noPoster' | 'none' | 'kept' | 'detail' | 'unchanged' | 'tags' | 'noTags'
export const detailFields = {
  title: '番名', bgm_tags: '标签', aliases: '别名', air_weekday: '放送星期',
  air_date: '开播日期', score: '评分', cover: '封面', total_episodes: '总集数',
}
export type DetailField = keyof typeof detailFields
export const wasFilled = (result?: BackfillResult) => result === 'cover' || result === 'detail' || result === 'tags'
export type BackfillIssue = {
  bgmId: number; source: BackfillSource; stage: BackfillStage; code: BackfillCode
  firstAt: number; lastAt: number; failures: number; elapsedMs?: number
  confirmedAt?: number; kept?: boolean; eligibleAt?: number | null
  followup?: { at: number; result: BackfillResult; fields?: DetailField[] }
  laterFailure?: { at: number; stage: BackfillStage; code: BackfillCode }
}
export function reviewableCover(row: BackfillIssue & { skipped?: string }) {
  return row.source === 'catalog' && row.stage === 'subject' && !row.followup && !row.skipped &&
    !row.laterFailure && (row.code === 'ETIMEDOUT' || row.code.endsWith('TIMEOUT'))
}
export type BackfillReport = {
  items: (BackfillIssue & { title: string; skipped?: 'manual' | 'excluded' })[]
  truncated: boolean
  unavailable: boolean
}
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
  issues?: { covers: BackfillReport; metadata: BackfillReport }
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

export type MetadataGap = { key:string; bgmId:number; title:string; fields:DetailField[]; traced:boolean }
export type MetadataRepair = { fields?:DetailField[]; errorCode?:BackfillCode; stale?:boolean }
