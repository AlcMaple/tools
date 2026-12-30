import { detailFields, failureMessages, wasFilled, type BackfillCode, type BackfillIssue, type BackfillResult, type BackfillStage, type DetailField, type Reason } from '../shared/operations'
import { db } from './db'
import { readSnapshot, tally, writeSnapshot } from './operation-history'

type Kind = 'covers' | 'metadata'
type Target = { source: 'catalog'; bgmId: number } | { source: 'detail' | 'import'; bgmId: number; trackId: number }
type Stored = Omit<BackfillIssue, 'laterFailure'> & { trackId?: number }
type Store = { items: Stored[]; truncated: boolean; unavailable: boolean; readOnly: boolean }
const stores = new Map<Kind, Store>()
const limit = 64
export const coverFailureDelayMs = 7 * 86_400_000

// 请求异常常带完整 URL 和响应片段，只保留已知错误码，原始异常留在服务端
export function backfillCode(error: unknown): BackfillCode {
  if (!(error instanceof Error)) return 'UNKNOWN'
  const http = /^(?:BGM |upstream )?HTTP ([1-5]\d\d)\b/.exec(error.message)
  if (http) return `HTTP ${Number(http[1])}`
  if (error.message === 'BGM cover rate limited') return 'COOLDOWN'
  if (error.message === 'invalid subject') return 'INVALID_SUBJECT'
  if (error.message === 'invalid cover URL') return 'INVALID_URL'
  if (error.message === 'cover queue full') return 'QUEUE_FULL'
  if (error.message.startsWith('unexpected content-type')) return 'IMAGE_TYPE'
  if (error.message === 'cover exceeds 8 MiB') return 'IMAGE_SIZE'
  if (error.message === 'empty cover') return 'EMPTY_IMAGE'
  if (error.message === 'invalid cover bytes') return 'INVALID_IMAGE'
  if (/已暂停在线回填|已停止回填/.test(error.message)) return 'PROTECTED'
  if (error instanceof SyntaxError) return 'INVALID_JSON'
  for (const cause of [error, error.cause]) {
    if (!cause || typeof cause !== 'object' || !('code' in cause)) continue
    const code = cause.code
    if (code === 'ERR_INVALID_URL') return 'INVALID_URL'
    if (typeof code !== 'string') continue
    if (code.startsWith('SQLITE_CONSTRAINT_')) return 'SQLITE_CONSTRAINT'
    if (code.startsWith('SQLITE_IOERR_')) return 'SQLITE_IOERR'
    if (/^(E|UND_ERR_|SQLITE_)/.test(code) && Object.hasOwn(failureMessages, code)) return code as BackfillCode
  }
  if (error.name === 'TimeoutError' || /timeout|timed out|超时/i.test(error.message)) return 'TIMEOUT'
  if (error.name === 'AbortError') return 'ABORTED'
  if (/fetch failed|terminated|network/i.test(error.message)) return 'NETWORK'
  return 'UNKNOWN'
}

function reason(code: BackfillCode): Reason {
  if (code === 'HTTP 429' || code === 'COOLDOWN') return 'limited'
  if (code === 'HTTP 403') return 'blocked'
  if (code.startsWith('HTTP 5')) return 'upstream'
  if (code.endsWith('TIMEOUT') || code === 'ETIMEDOUT') return 'timeout'
  return 'other'
}

export function pausesCover(code: BackfillCode) {
  return code === 'COOLDOWN' || code === 'HTTP 429' || code === 'QUEUE_FULL'
}

// 旧版只有这张表还能佐证部分失败；不把整天的最后一次原因套给每个条目
function legacyCovers(): Stored[] {
  const rows = db.prepare<[number], { bgm_id: number; checked_at: number }>(
    "SELECT bgm_id, checked_at FROM anime_cover WHERE status = 'error' AND bgm_id > 0 ORDER BY checked_at DESC LIMIT ?",
  ).all(limit + 1)
  return rows.map(({ bgm_id, checked_at }) => ({
    source: 'catalog', bgmId: bgm_id, stage: 'legacy', code: 'LEGACY', firstAt: checked_at, lastAt: checked_at,
    failures: 1, eligibleAt: checked_at + coverFailureDelayMs,
  }))
}

function validIssue(item: Stored, kind: Kind) {
  const number = (n: number | undefined) => n !== undefined && Number.isSafeInteger(n) && n >= 0
  const date = (n: number) => number(n) && n <= 8.64e15
  const fields = item.followup?.fields
  return (item.confirmedAt === undefined || date(item.confirmedAt)) && number(item.bgmId) && item.bgmId > 0 && date(item.firstAt) && date(item.lastAt) && number(item.failures) &&
    (kind === 'covers' ? item.source === 'catalog' : ['detail','import'].includes(item.source) && number(item.trackId)) &&
    ['subject','image','save','legacy'].includes(item.stage) &&
    typeof item.code === 'string' && (Object.hasOwn(failureMessages, item.code) || /^HTTP [1-5]\d\d$/.test(item.code)) &&
    (item.elapsedMs === undefined || number(item.elapsedMs)) && (item.kept === undefined || typeof item.kept === 'boolean') &&
    (item.eligibleAt == null || date(item.eligibleAt)) &&
    (fields === undefined || (Array.isArray(fields) && fields.length <= Object.keys(detailFields).length &&
      fields.every(key => typeof key === 'string' && Object.hasOwn(detailFields, key)))) &&
    (item.followup === undefined || (date(item.followup.at) &&
      ['cover','noPoster','none','kept','detail','unchanged','tags','noTags'].includes(item.followup.result)))
}

function store(kind: Kind) {
  const cached = stores.get(kind)
  if (cached) return cached
  const state: Store = { items: [], truncated: false, unavailable: false, readOnly: false }
  try {
    const saved = readSnapshot(`${kind}-issues`) as Pick<Store, 'items' | 'truncated'> | undefined
    const items = saved === undefined ? (kind === 'covers' ? legacyCovers() : []) : saved.items
    if (!Array.isArray(items) || !items.every(row => validIssue(row, kind))) throw Error('失败记录格式错误')
    state.truncated = saved?.truncated === true || items.length > limit
    state.items = items.slice(0, limit)
  } catch (error) {
    console.error('[后台任务] 失败记录读取异常，保留原文件', kind, error)
    state.unavailable = state.readOnly = true
  }
  stores.set(kind, state)
  return state
}

export function prepareCoverHistory() {
  // 必须在首次更新 anime_cover 之前取旧标记，否则第一次补成就会抹掉失败证据
  store('covers')
}

function save(kind: Kind, state: Store) {
  if (state.items.length > limit) {
    state.truncated = true
    state.items.length = limit
  }
  if (state.readOnly) return
  try {
    writeSnapshot(`${kind}-issues`, { items: state.items, truncated: state.truncated })
    state.unavailable = false
  } catch (error) {
    if (!state.unavailable) console.error('[后台任务] 失败记录保存异常', kind, error)
    state.unavailable = true
  }
}

// 仅用原追番行匹配回执，同一部番的另一位用户、删掉后重新添加的记录均不是原任务
function sameRecord(row: Stored, target: Target) {
  return row.bgmId === target.bgmId && (target.source === 'catalog' || row.trackId === target.trackId)
}

export function recordFailure(target: Target, stage: BackfillStage, error: unknown, started: number,
  cover?: Pick<BackfillIssue, 'kept' | 'eligibleAt'>) {
  const kind = target.source === 'catalog' ? 'covers' : 'metadata'
  const code = backfillCode(error)
  const now = Date.now()
  console.warn(`[后台任务] ${new Date(now).toISOString()} ${target.source}/${stage} bgm_id=${target.bgmId} ${code}`, error)
  const state = store(kind)
  const index = state.items.findIndex(row => !row.followup && sameRecord(row, target) && row.source === target.source &&
    row.stage === stage && row.code === code)
  const previous = index < 0 ? undefined : state.items.splice(index, 1)[0]
  state.items.unshift({
    source: target.source, bgmId: target.bgmId, trackId: target.source === 'catalog' ? undefined : target.trackId,
    stage, code, firstAt: previous?.firstAt ?? now, lastAt: now, failures: (previous?.failures ?? 0) + 1,
    confirmedAt: previous?.confirmedAt, elapsedMs: Math.max(0, now - started), ...cover,
  })
  save(kind, state)
  tally(kind, { failure: reason(code), code }, now)
  return code
}

export function recordFollowup(target: Target, result: BackfillResult, fields?: DetailField[]) {
  const kind = target.source === 'catalog' ? 'covers' : 'metadata'
  const state = store(kind)
  // 查过但没有新增不代表已经补好；后续确实写入时仍要更新原来的记录
  const changed = state.items.filter(row => sameRecord(row, target) &&
    (!row.followup || (!wasFilled(row.followup.result) && wasFilled(result))) &&
    (row.source === target.source || (row.source === 'import' && fields?.includes('bgm_tags'))))
  if (!changed.length) return false
  const at = Date.now()
  for (const row of changed) {
    delete row.confirmedAt
    row.followup = row.source === 'import' && fields?.includes('bgm_tags') ? { at, result: 'tags' } : { at, result, fields }
  }
  state.items = [...changed, ...state.items.filter(row => !changed.includes(row))]
  save(kind, state)
  return true
}

export function issueHistory(kind: Kind) {
  const { items, truncated, unavailable } = store(kind)
  // 同一次补全可能先在条目接口失败，下次又卡在图床。旧原因仍保留，但不能继续显示已经过期的复查时间
  const latest = new Map<string, Stored>()
  // 只把公开诊断字段交给看板；内部行号、个人番名和原始异常都不进入响应或剪贴板
  const rows = items.map((r): BackfillIssue => {
    const key = [r.source, r.bgmId, r.trackId].join(':')
    const later = r.followup ? undefined : latest.get(key)
    if (!r.followup && !later) latest.set(key, r)
    return {
      source: r.source, bgmId: r.bgmId, stage: r.stage, code: r.code, firstAt: r.firstAt, lastAt: r.lastAt,
      confirmedAt: r.confirmedAt, failures: r.failures, elapsedMs: r.elapsedMs, kept: r.kept, eligibleAt: r.eligibleAt,
      followup: r.followup && { at: r.followup.at, result: r.followup.result, fields: r.followup.fields },
      laterFailure: later && { at: later.lastAt, stage: later.stage, code: later.code },
    }
  })
  return { items: rows, truncated, unavailable }
}

export function setCoverReview(issue: BackfillIssue, confirmed: boolean) {
  const state = store('covers')
  if (state.readOnly) throw Error('封面记录只读')
  const items = state.items.map(row => row.bgmId === issue.bgmId && row.lastAt === issue.lastAt &&
    row.stage === issue.stage && row.code === issue.code && !row.followup
    ? { ...row, confirmedAt: confirmed ? Date.now() : undefined } : row)
  writeSnapshot('covers-issues', { items, truncated: state.truncated })
  state.items = items
  state.unavailable = false
}

export function pendingMetadata() {
  return store('metadata').items.filter(row => !row.followup)
}
