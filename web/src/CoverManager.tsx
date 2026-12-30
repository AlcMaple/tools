import { isArchiveId } from '../shared/archive-id'
import { useEffect, useRef, useState } from 'react'
import { formatName, type CoverAction, type CoverDetail, type CoverPage, type CoverRow, type CoverStatus } from '../shared/cover-check'
import { CoverActions, type CoverControls } from './CoverActions'
import { fetchApi, RequestTransportError } from './request'
import { toast } from './Toast'
import { Select } from './Select'
import { Ic } from './SketchIcon'
import './cover-manager.css'

const api = '/api/auth/admins/covers'
const date = (n: number) => new Date(n).toLocaleString('zh-CN', { hour12: false })
function size(n: number) {
  const i = Math.min(3, Math.floor(Math.log2(Math.max(1, n)) / 10))
  return Number((n / 1024 ** i).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB'][i]
}
async function read<T>(query: string, signal?: AbortSignal, method = 'GET'): Promise<T> {
  const res = await fetchApi(api + query, { signal, method, cache: 'no-store' })
  const data = await res.json()
  if (!res.ok) throw Error(data.error || '读取失败 ' + res.status)
  return data
}
const image = (uid: number, bid: number, original = false) =>
  api + '?view=image&uid=' + uid + '&bid=' + bid + (original ? '&original=1' : '')
const choices = [
  ['', '已上传封面'],
  ['ok', '正常'],
  ['bad', '异常'],
  ['missing', '缺失'],
  ['changed', '变化'],
  ['legacy', '历史外链'],
  ['all', '含默认与历史'],
]
const start = { kind: '', state: '', who: '', search: '', page: 0 }
function Detail({ row: r, ...controls }: CoverControls & { row: CoverRow }) {
  const [data, set] = useState<CoverDetail>()
  const [error, fail] = useState('')
  useEffect(() => {
    const c = new AbortController()
    void read<CoverDetail>('?view=detail&uid=' + r.uid + '&bid=' + r.bid, c.signal)
      .then(data => { if (!c.signal.aborted) set(data) })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
    return () => c.abort()
  }, [r])
  if (!data) return <p>{error || '读取中…'}</p>
  if (data.review && !data.review.recheck && data.review.verified !== r.verified) return (
    <div className="ops-detail cm-line">
      检查结果已更新，请重新核对封面
      <button type="button" className="cm-link" disabled={controls.busy} onClick={controls.check}>重新检查</button>
    </div>
  )
  return (
    <div className="ops-detail">
      <div className="cm-line cm-current">
        <span>当前：{data.source}{r.uid && data.tracked ? ' · 仍在追番' : ''}</span>
        {data.file && data.review?.actualMime && (
          <a className="cm-link" target="_blank" rel="noreferrer" href={image(r.uid, r.bid, true)}>
            查看原图 ↗
          </a>
        )}
      </div>
      {!!r.uid && <p>全站：{data.global}</p>}
      <div className="cm-line">
        {data.preview && (
          <a target="_blank" rel="noreferrer" href={image(r.uid, r.bid) + '&preview=1'}>
            <img alt="当前" src={image(r.uid, r.bid) + '&preview=1'} />
            当前预览
          </a>
        )}
        {data.globalPreview && (
          <a target="_blank" rel="noreferrer" href={image(0, r.bid) + '&preview=1'}>
            <img alt="默认" src={image(0, r.bid) + '&preview=1'} />
            默认预览
          </a>
        )}
        {data.review?.extraFile && data.globalFile && (
          <a className="cm-link" target="_blank" rel="noreferrer" href={image(r.uid, r.bid, true) + '&extra=1'}>
            查看未引用文件 ↗
          </a>
        )}
        {!!r.uid && data.globalFile && (
          <a target="_blank" rel="noreferrer" href={image(0, r.bid, true)}>
            <img alt="全站对照" src={image(0, r.bid)} />
            全站原图
          </a>
        )}
      </div>
      {data.review && <CoverActions row={r} detail={data} {...controls} />}
      {r.trusted && r.sha && r.trusted !== r.sha && (
        <details>
          <summary>对比上次确认的图片信息</summary>
          <p>上次：{r.trustedSize ? size(r.trustedSize) + ' · ' : ''}SHA-256 {r.trusted}</p>
          <p>本次：{size(r.size)} · SHA-256 {r.sha}</p>
        </details>
      )}
      {r.bid > 0 && !isArchiveId(r.bid) && (
        <p>
          <a className="cm-link" href={'https://bgm.tv/subject/' + r.bid} target="_blank" rel="noreferrer">
            Bangumi 条目 ↗
          </a>
        </p>
      )}
      {r.found && <p>发现异常：{date(r.found)}</p>}
      <strong>变更记录</strong>
      {!data.events.length && <p>暂无历史记录</p>}
      {data.events.map((e, i) => (
        <details key={i}>
          <summary className="cm-event">
            <time>{date(e.at)}</time> <span>{e.action}</span>
          </summary>
          <p>操作者 #{e.actor} · 已提交</p>
          <p>之前：{e.old_sha ? size(e.old_size!) + ' · SHA-256 ' + e.old_sha : '无已知摘要'}</p>
          <p>
            之后：{e.sha ? size(e.size!) + ' · SHA-256 ' + e.sha : e.action.startsWith('管理日志') ? '无已知摘要' : '无本地封面'}
          </p>
        </details>
      ))}
    </div>
  )
}

export function CoverManager({ owner }: { owner: number }) {
  const [status, set] = useState<CoverStatus>({})
  const [error, fail] = useState('')
  const [attempt, refresh] = useState<{ full?: boolean; saved?: string }>({})
  const [saving, setSaving] = useState(false)
  const write = useRef<AbortController>()
  const [query, change] = useState<typeof start>()
  const [last, setLast] = useState<{ uid: number; bid: number; query?: typeof start }>()
  const [page, show] = useState<CoverPage>()
  const [selected, select] = useState('')
  const { report, live } = status
  const busy = saving || (!!status.progress && !error)
  const check = () => refresh({ full: false })
  useEffect(() => () => write.current?.abort(), [])

  async function resolve(r: CoverRow, revision: string, action: CoverAction, file?: File) {
    if (busy || write.current) return
    const c = new AbortController()
    write.current = c
    setSaving(true)
    const data = JSON.stringify({ expectedOwner: owner, uid: r.uid, bid: r.bid, revision, action })
    const form = new FormData()
    if (file) {
      form.set('data', data)
      form.set('file', file)
    }
    try {
      const res = await fetchApi(api + '/resolve', {
        method: 'POST', cache: 'no-store', signal: c.signal, body: file ? form : data,
        headers: file ? undefined : { 'Content-Type': 'application/json' },
      })
      if (!res.headers.get('Content-Type')?.includes('application/json')) {
        throw Error(res.status === 413 ? '图片太大，请选择 4 MB 以内的图片' : '未收到处理结果（HTTP ' + res.status + '），请重新检查')
      }
      const result = await res.json()
      if (c.signal.aborted) return
      if (!res.ok) {
        if (res.status === 409 || res.status === 403) {
          select('')
          change(current => current && { ...current })
          refresh({})
        }
        throw Error(result.error || '处理失败 ' + res.status)
      }
      select('')
      show(undefined)
      setLast({ uid: r.uid, bid: r.bid, query })
      if (result.warning) toast(result.warning, { err: true })
      else toast('已保存，正在复查')
      refresh({ saved: result.warning ? undefined : '#' + r.bid + ' · ' + result.label })
    } catch (e) {
      if (c.signal.aborted) return
      const reason = e instanceof RequestTransportError
        ? (e.kind === 'offline' ? '网络已断开' : e.kind === 'timeout' ? '等待处理结果超时' : '连接已中断') + '，请先复查封面再操作'
        : e instanceof Error ? e.message : '请重新检查封面状态'
      toast(reason, { err: true })
    } finally {
      write.current = undefined
      if (!c.signal.aborted) setSaving(false)
    }
  }

  useEffect(() => {
    const c = new AbortController()
    let timer: number | undefined
    let saved = attempt.saved
    async function poll(post: boolean) {
      try {
        const data = await read<CoverStatus>(post && attempt.full ? '?full=1' : '', c.signal, post ? 'POST' : 'GET')
        if (c.signal.aborted) return
        timer = undefined
        set(data)
        if (data.progress) timer = window.setTimeout(() => void poll(false), 2000)
        else if (saved) {
          toast(data.error ? '已保存，但复查未完成，请重新检查' : saved + '，复查完成', { err: !!data.error })
          saved = undefined
        }
      } catch (e) {
        if (!c.signal.aborted) fail(String(e))
      }
    }
    fail('')
    void poll(attempt.full !== undefined)
    const resume = () => {
      if (!document.hidden && !timer) void poll(false)
    }
    document.addEventListener('visibilitychange', resume)
    return () => {
      c.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [attempt])
  const reviewing = !!attempt.saved && !!status.progress
  useEffect(() => {
    if (!query || reviewing) return
    const c = new AbortController()
    show(undefined)
    select('')
    fail('')
    const timer = setTimeout(() => {
      void read<CoverPage>('?' + new URLSearchParams({ ...query, page: String(query.page), view: 'list' }), c.signal)
        .then(result => {
          if (c.signal.aborted) return
          if (query.page > 0 && !result.rows.length && !result.users.length) {
            change({ ...query, page: query.page - 1 })
          } else show(result)
        })
        .catch((e) => {
          if (!c.signal.aborted) fail(e.message)
        })
    }, 220)
    return () => {
      clearTimeout(timer)
      c.abort()
    }
  }, [query, report?.at, live?.version, reviewing])
  const bad = report ? report.global.bad + report.personal.bad : 0
  function filter(values: Partial<typeof start>) {
    change({ ...(query || start), page: 0, ...values })
  }
  return (
    <section className="cm ops-tasks" aria-label="封面管理">
      <div className="ops-item cm-sheet">
        <div className="cm-line">
          <strong className="cm-total">
            {live ? (
              <>
                <b>{(live.catalog + live.shared + live.personal).toLocaleString()}</b> 张已上传封面
              </>
            ) : (
              '读取中…'
            )}
          </strong>
          <button
            className="btn btn-sm btn-ghost"
            type="button"
            onClick={() => change(query ? undefined : { ...start, state: 'all' })}
          >
            <Ic name={query ? 'x' : 'search'} />
            {query ? '收起' : '查询'}
          </button>
        </div>
        {live && (
          <div className="cm-ledger">
            {(
              [
                ['catalog', 'pencil', '管理员目录', live.catalog],
                ['shared', 'tracks', '公开条目', live.shared],
                ['personal', 'star', '个人封面', live.personal],
                ['users', 'user', '持有用户', live.users],
              ] as const
            ).map(([kind, icon, title, count]) => (
              <button type="button" key={kind} onClick={() => change({ ...start, kind })}>
                <Ic name={icon} />
                {title}
                <span />
                <b>{count.toLocaleString()}</b>
                {kind === 'users' ? '人' : '张'}
                <Ic name="chev" cls="ic ic-sm" />
              </button>
            ))}
          </div>
        )}
        <div className="cm-line cm-health">
          {status.progress && !error ? (
            <span role="status">已核对 {status.progress.done} / {status.progress.total}</span>
          ) : bad ? (
            <button type="button" className="cm-link cm-alert" onClick={() => change({ ...start, state: 'bad' })}>
              <Ic name="alert" />
              上次发现 {bad} 张异常 ›
            </button>
          ) : report && !status.error && !error ? (
            <span className="cm-ok">
              <Ic name="check" />
              上次检查正常
            </span>
          ) : (
            <span>{report ? '保留上次结果' : '尚未检查'}</span>
          )}
          <button
            type="button"
            className="btn btn-sm cm-refresh"
            disabled={busy}
            onClick={check}
          >
            <Ic name="refresh" />
            {status.progress && !error ? '检查中' : report ? '增量检查' : '首次检查'}
          </button>
        </div>
        {(error || status.error) && <p role="alert">{error || status.error}</p>}
        {!!live?.pending && !status.progress && <p className="muted">{live.pending} 条变动待检查</p>}
        {report && (
          <details className="cm-notes">
            <summary>
              检查详情 · {date(report.at)}
              <Ic name="chev" cls="ic ic-sm" />
            </summary>
            <p>上次占用 {size(report.global.size + report.personal.size)} · 每天 04:00 自动检查</p>
            {report.checked != null && (
              <p>
                读取 {report.checked} 张 · 沿用上次结果 {report.reused} 张
              </p>
            )}
            {[report.global, report.personal].map((s, i) => {
              const kind = i ? 'personal' : 'site'
              return (
                <div key={kind} className="ops-detail">
                  <button
                    type="button"
                    className="cm-link"
                    onClick={() => change({ ...start, kind, state: s.bad ? 'bad' : 'ok' })}
                  >
                    {i ? '个人' : '全站'} · 正常 {s.healthy} · 异常 {s.bad} · 缺失 {s.missing} · {size(s.size)}
                  </button>
                  {s.previous !== undefined && (
                    <button className="cm-delta" type="button" onClick={() => change({ ...start, kind, state: 'changed' })}>
                      {s.previous} → {s.total} 张 · 新增 {s.added} · 更换 {s.replaced} · 移除 {s.removed} · 异常消失 {s.lost}
                    </button>
                  )}
                </div>
              )
            })}
            <div className="cm-line">
              {!!report.legacy && (
                <button className="cm-link" type="button" onClick={() => change({ ...start, state: 'legacy' })}>
                  历史外链 {report.legacy}
                </button>
              )}
              <button
                className="btn btn-sm"
                type="button"
                disabled={busy}
                onClick={() => refresh({ full: true })}
              >
                完整检查
              </button>
            </div>
          </details>
        )}
      </div>
      {query && (
        <>
          <div className="cm-filter">
            <Select
              placeholder="归属"
              options={[
                ['', '全部归属'],
                ['site', '全站封面'],
                ['catalog', '管理员目录'],
                ['shared', '公开条目'],
                ['personal', '个人封面'],
                ['users', '持有用户'],
              ].map(([id, text]) => ({ id, text }))}
              value={query.kind}
              onChange={(kind) =>
                filter({
                  kind,
                  who: ['site', 'catalog', 'shared'].includes(kind) ? '' : query.who,
                  state: kind === 'users' ? '' : query.state,
                })
              }
            />
            {query.kind !== 'users' && (
              <Select
                placeholder="状态"
                options={choices.map(([id, text]) => ({ id, text }))}
                value={query.state}
                onChange={(state) => filter({ state })}
              />
            )}
          </div>
          <div className="cm-line">
            {!['site', 'catalog', 'shared'].includes(query.kind) && (
              <input
                type="search"
                aria-label="用户名或用户 ID"
                placeholder="用户名或用户 ID"
                value={query.who}
                onChange={(e) => filter({ who: e.target.value })}
              />
            )}
            {query.kind !== 'users' && (
              <input
                type="search"
                aria-label="番名或 BGM ID"
                placeholder="番名或 BGM ID"
                value={query.search}
                onChange={(e) => filter({ search: e.target.value })}
              />
            )}
          </div>
          {page?.users.map((u) => (
            <div key={u.uid} className="ops-item cm-line">
              <button
                type="button"
                className="cm-link"
                onClick={() => change({ ...start, kind: 'personal', who: String(u.uid) })}
              >
                {u.name} #{u.uid}
              </button>
              <span>
                {u.n} 张 · {size(u.size)} · 异常 {u.bad}
              </span>
            </div>
          ))}
          {page?.rows.map((r) => {
            const id = r.uid + ':' + r.bid
            return (
              <article className="ops-item" key={id}>
                <button
                  type="button"
                  className="cm-card"
                  aria-expanded={id === selected}
                  onClick={() => select(selected === id ? '' : id)}
                >
                  {(r.pending || (!!r.size && r.dimensions)) && <img loading="lazy" alt="" src={image(r.uid, r.bid)} />}
                  <span className="cm-meta">
                    <strong>
                      {r.title || '未找到番名'} #{r.bid}
                    </strong>
                    <br />
                    {r.source} {r.uid ? '· ' + r.name + ' #' + r.uid : ''} {r.change}
                    <br />
                    {r.recordedMime ? (
                      <span className="cm-compare">
                        <span>原图 <b>{formatName(r.mime)}</b></span>
                        <span>记录 <b>{formatName(r.recordedMime)}</b></span>
                      </span>
                    ) : r.mime ? (r.size ? '' : '记录 ') + formatName(r.mime) + ' ' : ''}
                    {r.dimensions} {r.size ? <span className="cm-size">{size(r.size)}</span> : ''}
                    {r.uploaded && (
                      <>
                        <br />
                        上传 {date(r.uploaded)}
                      </>
                    )}
                    {r.changed && r.changed !== r.uploaded && (
                      <>
                        <br />
                        最近操作 {date(r.changed)}
                      </>
                    )}
                    {r.issues.length ? (
                      <span className="cm-alert">{r.issues.join(' · ')}</span>
                    ) : r.pending ? (
                      '待检查'
                    ) : r.expected ? (
                      ' · 正常'
                    ) : (
                      ''
                    )}
                  </span>
                  <Ic name="chev" cls="ic ic-sm cm-toggle" />
                </button>
                {id === selected && <Detail row={r} busy={busy} check={check}
                  resolve={(revision, action, file) => resolve(r, revision, action, file)} />}
              </article>
            )
          })}
          {page && !page.users.length && !page.rows.length && (
            <div className="cm-line">
              <span>没有匹配记录</span>
              {last?.query === query && !busy && (
                <button type="button" className="cm-link cm-last" onClick={() => change({
                  ...start, kind: last.uid ? 'personal' : 'site', state: 'all',
                  search: String(last.bid), who: last.uid ? String(last.uid) : '',
                })}>查看刚处理的 #{last.bid} ›</button>
              )}
            </div>
          )}
          {page && (page.more || query.page > 0) && (
            <div className="cm-line">
              <button
                className="btn btn-sm"
                type="button"
                disabled={!query.page}
                onClick={() => filter({ page: query.page - 1 })}
              >
                上一页
              </button>
              第 {query.page + 1} 页
              <button className="btn btn-sm" type="button" disabled={!page.more} onClick={() => filter({ page: query.page + 1 })}>
                下一页
              </button>
            </div>
          )}
        </>
      )}
    </section>
  )
}
