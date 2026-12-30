import { useState } from 'react'
import { auth } from './auth'
import { reviewableCover, detailFields, failureMessages, wasFilled, type BackfillCode, type BackfillIssue, type BackfillReport, type Daily } from '../shared/operations'

const dateOptions = { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false } as const
const short = new Intl.DateTimeFormat('zh-CN', dateOptions)
const eventTime = new Intl.DateTimeFormat('zh-CN', { ...dateOptions, second: '2-digit' }).format
const precise = new Intl.DateTimeFormat('zh-CN', { ...dateOptions, year: 'numeric', second: '2-digit' })
export const time = (at: number | null) => at ? short.format(at) : '暂无记录'
export const timestamp = (at: number) => precise.format(at)

function causeText(code: BackfillCode) {
  if (!code.startsWith('HTTP ')) return failureMessages[code as keyof typeof failureMessages]
  return code === 'HTTP 429' ? '上游限流' : code === 'HTTP 403' ? '上游拒绝访问' :
    code === 'HTTP 404' ? '上游找不到资源' : code.startsWith('HTTP 5') ? '上游服务异常' : '上游请求失败'
}

export function failureText(code: BackfillCode) {
  return causeText(code) + (code === 'LEGACY' ? '' : '（' + code + '）')
}

const results = {
  noPoster: ['BGM 暂无封面', 'BGM 暂无封面，后续按计划复查'],
  cover: ['已补全', '已取得并保存封面'], none: ['复查无图', '复查未取得封面'],
  kept: ['沿用旧图', '复查未取得新图，已保留原封面'],
  detail: ['已补全', '已写入追番资料'], unchanged: ['无新增', '已查到详情，没有可新增的资料'],
  tags: ['已补全', '已写入标签'], noTags: ['无标签', '已查到详情，上游未返回标签'],
}

function stageText(row: Pick<BackfillIssue, 'stage' | 'source'>) {
  if (row.stage === 'legacy') return '历史检查'
  if (row.source === 'catalog') return row.stage === 'subject' ? '查询封面地址' : row.stage === 'image' ? '获取封面图片' : '保存封面记录'
  const source = row.source === 'detail' ? '追番详情' : '导入后补标签'
  return source + (row.stage === 'save' ? ' · 写入资料' : ' · 查询条目')
}

type ReportItem = BackfillReport['items'][number]

function followupText(row: ReportItem, at: number, disabled: boolean, format: (n: number) => string) {
  if (row.confirmedAt && reviewableCover(row)) return format(row.confirmedAt) + ' · 管理员已确认 BGM 暂无封面' +
    (row.kept ? '，保留原图' : '') + (!disabled && row.eligibleAt != null ? '，后台继续定期检查' : '')
  if (row.followup) {
    const { fields, result } = row.followup
    const outcome = result === 'detail' && fields?.length ? '已补全' + fields.map(field => detailFields[field]).join('、') : results[result][1]
    return format(row.followup.at) + ' · ' + outcome
  }
  if (row.skipped) return row.skipped === 'manual' ? '使用管理员封面，跳过自动补全' : '当前不在自动补全范围内'
  if (row.laterFailure) {
    const { stage, code, at } = row.laterFailure
    return format(at) + ' · 再次失败：' + stageText({ source: row.source, stage }) + ' · ' + failureText(code)
  }
  if (row.code === 'PROTECTED') return '该条目已暂停在线回填'
  if (row.source === 'detail') return '本次运行不再自动重试，服务重启后按需补全'
  if (row.source === 'import') return '本次导入不重试，后续补到标签时更新'
  const retained = row.kept ? '已保留原封面 · ' : ''
  if (disabled) return retained + '自动补全已停用'
  if (row.eligibleAt === null) return retained + '暂无定期复查计划'
  if (row.eligibleAt === undefined) return retained + '本轮暂停，等待后续检查'
  return retained + (row.eligibleAt > at ? format(row.eligibleAt) + ' 后可复查' : '已到复查时间，暂无后续结果')
}

function describe(row: ReportItem, at: number, disabled: boolean) {
  const reviewable = reviewableCover(row)
  const confirmed = reviewable && !!row.confirmedAt
  const waiting = reviewable && !confirmed && !disabled && row.failures === 1 &&
    typeof row.eligibleAt === 'number' && row.eligibleAt > at
  const status = confirmed ? '已确认暂无封面' : waiting ? '系统稍后检查' : row.followup ? results[row.followup.result][0] : row.skipped ? '已跳过' : row.laterFailure ? '再次失败' : '暂无后续'
  const stage = stageText(row)
  const reason = failureText(row.code)
  const repeated = row.failures > 1
  const period = (format: (n: number) => string) => {
    const last = format(row.lastAt)
    if (!repeated) return last
    const first = format(row.firstAt)
    return (first === last ? last : first + ' 至 ' + last) + ' · 失败 ' + row.failures + ' 次'
  }
  const duration = row.elapsedMs === undefined ? '' : ' · ' + (repeated ? '最近' : '') + '总用时 ' +
    (row.elapsedMs < 1000 ? row.elapsedMs + ' ms' : (row.elapsedMs / 1000).toFixed(1) + ' 秒')
  const queued = row.code === 'QUEUE_FULL' || row.code === 'COOLDOWN'
  const site = queued ? (row.stage === 'subject' ? '条目请求队列' : '图片请求队列') :
    row.stage === 'subject' ? 'api.bgm.tv/v0/subjects/' + row.bgmId :
    row.stage === 'image' ? '图片缓存 / lain.bgm.tv' : row.stage === 'save' ? '本站存储' : ''
  const id = 'BGM #' + row.bgmId
  const copied = [
    [row.title, id, status].filter(Boolean).join(' · '),
    [stage, site, reason].filter(Boolean).join(' · '),
    period(timestamp) + (row.elapsedMs === undefined ? '' : ' · 最近总用时 ' + row.elapsedMs + ' ms（含排队）'),
    '后续：' + followupText(row, at, disabled, timestamp),
    row.stage !== 'legacy' && '日志定位：' + row.source + '/' + row.stage + ' bgm_id=' + row.bgmId,
  ].filter(Boolean).join('\n')
  return {
    id, title: row.title, bgmId: row.bgmId, status, waiting, reviewable, lastAt: row.lastAt, confirmedAt: row.confirmedAt, noPoster: confirmed || row.followup?.result === 'noPoster', pending: !confirmed && !waiting && !row.followup && !row.skipped,
    skipped: !!row.skipped, filled: wasFilled(row.followup?.result),
    search: [row.title, id, status, stage, reason].join(' ').toLowerCase(),
    reason: stage + ' · ' + causeText(row.code), code: row.code === 'LEGACY' ? '' : row.code,
    when: period(eventTime) + duration, followup: followupText(row, at, disabled, eventTime), copied,
  }
}

export function backfillView(report: BackfillReport | undefined, days: Daily[], at: number, disabled = false, metadata = false) {
  const items = (report?.items ?? []).map(row => describe(row, at, disabled))
    .sort((a, b) => Number(b.pending) - Number(a.pending))
  const pending = items.filter(row => row.pending).length
  const restored = items.filter(row => row.filled).length
  const skipped = items.filter(row => row.skipped).length
  const waiting = items.filter(row => row.waiting).length
  const noPoster = items.filter(row => row.noPoster).length
  const other = items.length - pending - restored - skipped - waiting - noPoster
  const legacy = days.reduce((n, day) => n + Math.max(0, day.failed - (day.traced ?? 0)), 0)
  const notes = [
    report?.unavailable && '失败明细读写异常，部分记录可能缺失',
    report?.truncated && '仅保留最近更新的 ' + items.length + ' 组，早期明细已省略',
    legacy && legacy + ' 次失败只留了日汇总，缺少条目编号，无法确认番名和恢复结果，不计入待跟进',
    metadata && !!legacy && '点「检查缺项」查看现在仍缺资料的追番，当前缺项不一定是当时失败的条目',
    metadata && !!pending && '点「检查缺项」，找到对应编号后选「补全此条」；限流或上游异常时请稍后再处理',
  ].filter((v): v is string => typeof v === 'string')
  if (!items.length && !notes.length) return
  const counts = [
    { kind: 'pending', value: pending, label: '待跟进' },
    { kind: 'waiting', value: waiting, label: '系统稍后检查' },
    { kind: 'noPoster', value: noPoster, label: 'BGM 暂无封面' },
    { kind: 'filled', value: restored, label: '已补全' },
    { kind: 'other', value: other, label: '复查无新增' },
    { kind: 'skipped', value: skipped, label: '已跳过' },
  ].filter(c => c.value).map(c => ({ kind: c.kind, text: c.value + ' 组' + c.label }))
  const lines = [counts.map(c => c.text).join(' · '), ...notes, items.map(r => r.copied).join('\n\n')].filter(Boolean)
  return { items, notes, counts, lines }
}

export type BackfillView = NonNullable<ReturnType<typeof backfillView>>

const pageSize = 4
type Review = { owner:number; refresh:()=>void }
function CoverReview({ row, review }: { row:BackfillView['items'][number]; review:Review }) {
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  async function save() {
    setBusy(true)
    setError('')
    try {
      await auth.reviewCover(review.owner,row.bgmId,row.lastAt,row.confirmedAt ?? null)
      review.refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally { setBusy(false) }
  }
  return <div className="ops-copy">
    <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={save}>
      {row.confirmedAt ? '撤销确认' : '确认 BGM 暂无封面'}
    </button>
    <span role="alert">{error}</span>
  </div>
}

export function BackfillDetails({ view, review }: { view: BackfillView; review?:Review }) {
  const [limit, setLimit] = useState(pageSize)
  const [query, setQuery] = useState('')
  const term = view.items.length > pageSize ? query.trim().toLowerCase() : ''
  const matches = term ? view.items.filter(row => row.search.includes(term)) : view.items
  return <>
    {view.notes.map(note => <p className="ops-notice" key={note}>{note}</p>)}
    {view.items.length > pageSize && <input type="search" className="ops-find" value={query} placeholder="搜索番名、BGM 编号或错误码"
      aria-label="搜索失败记录" onChange={event => { setQuery(event.target.value); setLimit(pageSize) }} />}
    {matches.length > 0 && <ol className="ops-issues">
      {matches.slice(0, limit).map((row, i) => <li key={i} data-pending={row.pending}>
        <div className="ops-subject">
          <strong>{row.title && row.title + ' '}<a href={'https://bgm.tv/subject/' + row.bgmId} target="_blank" rel="noreferrer">{row.id} ↗</a></strong>
          <span>{row.status}</span>
        </div>
        <div className="ops-cause">{row.reason}{row.code && <span>（{row.code}）</span>}</div>
        <div>{row.when}</div>
        <div className="ops-followup">{row.followup}</div>
        {review && row.reviewable && <CoverReview key={row.bgmId+':'+row.lastAt+':'+row.confirmedAt} row={row} review={review} />}
      </li>)}
    </ol>}
    {!matches.length && term && <p>没有匹配的失败记录</p>}
    {matches.length > limit && <button type="button" className="btn btn-sm btn-ghost ops-more" onClick={() => setLimit(n => n + pageSize)}>
      显示更多（还剩 {matches.length - limit} 组）
    </button>}
  </>
}
