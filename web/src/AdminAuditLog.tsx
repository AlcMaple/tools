import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ADMIN_ACTIONS, type AdminAuditPage } from '../shared/admin-audit'
import { auth } from './auth'
import { Popover } from './Popover'
import { Ic } from './SketchIcon'
import { Select } from './Select'

const types = [{ id: '', text: '全部操作' }, ...Object.entries(ADMIN_ACTIONS).map(([id, text]) => ({ id, text }))]
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const localMinute = (date: Date): string => {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function minute(value: string, field: string): number | undefined {
  const text = value.trim().replace('T', ' ')
  if (!text) return undefined
  const date = new Date(text.replace(' ', 'T') + ':00')
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(text) || !Number.isFinite(date.getTime()) || date.getTime() < 0 || localMinute(date) !== text) {
    throw new Error(`${field}格式应为「年-月-日 时:分」`)
  }
  return date.getTime()
}

function AuditDate({ label, value, defaultTime, onChange }: {
  label: string; value: string; defaultTime: string; onChange: (value: string) => void
}): JSX.Element {
  const trigger = useRef<HTMLButtonElement>(null)
  const [month, setMonth] = useState<Date | null>(null)
  const [time, setTime] = useState(defaultTime)
  const year = month?.getFullYear() ?? 0
  const index = month?.getMonth() ?? 0
  const [selected, setSelected] = useState('')
  const [unit, setUnit] = useState<'小时' | '分钟' | null>(null)
  const [hour, minute] = time.split(':')
  function choose(day: string): void {
    onChange(day ? day + ' ' + time : '')
    setMonth(null)
    trigger.current?.focus()
  }
  return <div className="field">
    <span className="field-label">{label}</span>
    <button ref={trigger} type="button" className="dd-trigger" aria-expanded={!!month}
      aria-label={label + ' ' + (value || '不限')} onClick={() => {
        setSelected(value.slice(0, 10) || localMinute(new Date()).slice(0, 10))
        setUnit(null)
        setTime(value.slice(11) || defaultTime)
        setMonth(month ? null : value ? new Date(value.slice(0, 10) + 'T12:00') : new Date())
      }}>
      <span>{value || '选择日期'}</span><Ic name="calendar" cls="ic" />
    </button>
    <Popover anchor={trigger} open={!!month} onClose={() => setMonth(null)} matchWidth maxHeight={420} className="dd audit-calendar">
      {month && <>
        {unit ? <>
          <div className="audit-month">
            <button type="button" onClick={() => setUnit(null)}>返回</button>
            <strong>选择{unit}</strong>
            <span>{selected.slice(5)}</span>
          </div>
          <div className="audit-time-grid">
            {Array.from({ length: unit === '小时' ? 24 : 60 }, (_, i) => {
              const n = String(i).padStart(2, '0')
              return <button type="button" key={unit + n} aria-label={n + unit}
                aria-pressed={n === (unit === '小时' ? hour : minute)}
                onClick={() => {
                  setTime(unit === '小时' ? n + ':' + minute : hour + ':' + n)
                  setUnit(unit === '小时' ? '分钟' : null)
                }}>{n}</button>
            })}
          </div>
        </> : <>
          <div className="audit-month">
            <button type="button" aria-label="上个月" disabled={year === 1970 && index === 0} onClick={() => setMonth(new Date(year, index - 1, 1))}>‹</button>
            <strong>{year} 年 {index + 1} 月</strong>
            <button type="button" aria-label="下个月" onClick={() => setMonth(new Date(year, index + 1, 1))}>›</button>
          </div>
          <div className="audit-days">
            {Array.from('一二三四五六日', day => <span key={day}>{day}</span>)}
            {Array.from({ length: new Date(year, index + 1, 0).getDate() }, (_, i) => {
              const date = new Date(year, index, i + 1, 12)
              const day = localMinute(date).slice(0, 10)
              return <button type="button" key={day} aria-label={day} aria-pressed={day === selected}
                style={i ? undefined : { gridColumnStart: date.getDay() || 7 }}
                onClick={() => setSelected(day)}>{i + 1}</button>
            })}
          </div>
        </>}
        <div className="audit-month">
          <div className="audit-time">
            <button type="button" aria-label={'选择小时 ' + hour} aria-expanded={unit === '小时'}
              onClick={() => setUnit(unit === '小时' ? null : '小时')}>{hour} 时</button>
            <button type="button" aria-label={'选择分钟 ' + minute} aria-expanded={unit === '分钟'}
              onClick={() => setUnit(unit === '分钟' ? null : '分钟')}>{minute} 分</button>
          </div>
          <button type="button" onClick={() => choose('')}>清空</button>
          <button type="button" onClick={() => choose(selected)}>确定</button>
        </div>
      </>}
    </Popover>
  </div>
}

interface Listing { params: URLSearchParams; cursors: number[] }
type Result = { listing: Listing; page: AdminAuditPage } | { listing: Listing; error: string }
const emptyListing = (): Listing => ({ params: new URLSearchParams(), cursors: [] })

export function AdminAuditLog(): JSX.Element {
  const [action, setAction] = useState('')
  const [q, setQ] = useState('')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [invalid, setInvalid] = useState('')
  const [listing, setListing] = useState(emptyListing)
  const [result, setResult] = useState<Result | null>(null)
  const current = result?.listing === listing ? result : null
  const page = current && 'page' in current ? current.page : null

  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams(listing.params)
    const cursor = listing.cursors.at(-1)
    if (cursor !== undefined) params.set('before', String(cursor))
    void auth.adminAudit(params, controller.signal).then(page => {
      if (!controller.signal.aborted) setResult({ listing, page })
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ listing, error: error instanceof Error ? error.message : '读取操作日志失败' })
    })
    return () => controller.abort()
  }, [listing])

  function search(event: FormEvent): void {
    event.preventDefault()
    try {
      const from = minute(start, '开始时间'), to = minute(end, '结束时间')
      if (from !== undefined && to !== undefined && from > to) throw new Error('开始时间晚于结束时间')
      const params = new URLSearchParams()
      if (from !== undefined) params.set('from', String(from))
      if (to !== undefined) params.set('to', String(to))
      if (action) params.set('action', action)
      if (q.trim()) params.set('q', q.trim())
      setInvalid('')
      setListing({ params, cursors: [] })
    } catch (error) { setInvalid(error instanceof Error ? error.message : '时间范围无效') }
  }

  function reset(): void {
    setQ(''); setAction(''); setStart(''); setEnd(''); setInvalid(''); setListing(emptyListing())
  }

  const today = localMinute(new Date()).slice(0, 10)
  return <section className="admin-audit" aria-label="管理员操作日志">
    <form onSubmit={search} className="admin-audit-form">
      <div className="admin-audit-line">
        <div className="field" role="group" aria-label="操作类型">
          <span className="field-label">操作类型</span>
          <Select options={types} value={action} onChange={setAction} placeholder="全部操作" />
        </div>
        <label className="field"><span className="field-label">关键词</span><span className="field-row">
          <input type="search" placeholder="管理员、作品、用户名或编号" maxLength={100} value={q} onChange={e => setQ(e.target.value)} />
        </span></label>
      </div>
      <div className="admin-audit-line">
        <AuditDate label="开始时间（本地）" value={start} defaultTime="00:00" onChange={setStart} />
        <AuditDate label="结束时间（本地）" value={end} defaultTime="23:59" onChange={setEnd} />
      </div>
      <div className="row">
        <button type="submit" className="btn btn-sm btn-primary">查询</button>
        <button type="button" className="btn btn-sm" onClick={() => { setStart(today + ' 00:00'); setEnd(today + ' 23:59'); setInvalid('') }}>填入今天</button>
        <button type="button" className="btn btn-sm btn-ghost" onClick={reset}>重置筛选</button>
      </div>
      <p className="form-note err admin-audit-validation" aria-live="polite">{invalid}</p>
    </form>
    {!current ? <p className="small muted" role="status">正在读取操作日志…</p>
      : 'error' in current ? <div className="row"><span role="alert">{current.error}</span>
        <button type="button" className="btn btn-sm" onClick={() => setListing({ ...listing })}>重新读取</button></div>
      : !current.page.items.length ? <p className="small muted" role="status">{listing.params.size ? '没有符合条件的操作记录' : '还没有管理员操作记录'}</p>
      : <ol className="admin-audit-list">{current.page.items.map(entry => <li key={entry.id}>
        <div className="admin-audit-head"><strong>{ADMIN_ACTIONS[entry.action]}</strong>
          <time dateTime={new Date(entry.at).toISOString()}>{timeFormat.format(entry.at)}</time></div>
        <div>{entry.targetName} {entry.targetId && <small className="muted">#{entry.targetId}</small>}</div>
        <div className="small muted">操作人：{entry.actorName} #{entry.actorId}{entry.detail && ' · ' + entry.detail}</div>
      </li>)}</ol>}
    {(listing.cursors.length > 0 || page?.next) && <nav className="row" aria-label="日志翻页">
      <button type="button" className="btn btn-sm" disabled={!listing.cursors.length || !current} onClick={() => setListing({ ...listing, cursors: listing.cursors.slice(0, -1) })}>上一页</button>
      <span className="small">第 {listing.cursors.length + 1} 页</span>
      <button type="button" className="btn btn-sm" disabled={!page?.next} onClick={() => {
        if (page?.next) setListing({ ...listing, cursors: [...listing.cursors, page.next] })
      }}>下一页</button>
    </nav>}
  </section>
}
