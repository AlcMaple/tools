import { isArchiveId } from '../shared/archive-id'
import { useEffect, useState } from 'react'
import type { CoverDetail, CoverPage, CoverRow, CoverStatus } from '../shared/cover-check'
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
  const res = await fetch(api + query, { signal, method, cache: 'no-store' })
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
function Detail({ row: r }: { row: CoverRow }) {
  const [data, set] = useState<CoverDetail>()
  const [error, fail] = useState('')
  useEffect(() => {
    const c = new AbortController()
    void read<CoverDetail>('?view=detail&uid=' + r.uid + '&bid=' + r.bid, c.signal)
      .then(set)
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message)
      })
    return () => c.abort()
  }, [r])
  if (!data) return <p>{error || '读取中…'}</p>
  return (
    <div className="ops-detail">
      <p>
        {r.uid ? (data.tracked ? '仍在追番' : '追番记录不存在') + ' · ' : ''}当前：{data.source} ·{' '}
        {data.file ? '图片仍在' : '无本地图片'}
      </p>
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
        {data.file && (
          <a className="btn btn-sm" target="_blank" rel="noreferrer" href={image(r.uid, r.bid, true)}>
            查看原图
          </a>
        )}
        {!!r.uid && data.globalFile && (
          <a target="_blank" rel="noreferrer" href={image(0, r.bid, true)}>
            <img alt="全站对照" src={image(0, r.bid)} />
            全站原图
          </a>
        )}
      </div>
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
          <summary>
            {date(e.at)} · {e.action}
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

export function CoverManager() {
  const [status, set] = useState<CoverStatus>({})
  const [error, fail] = useState('')
  const [attempt, refresh] = useState(0)
  const [query, change] = useState<typeof start>()
  const [page, show] = useState<CoverPage>()
  const [selected, select] = useState('')
  const { report, live } = status
  useEffect(() => {
    const c = new AbortController()
    let timer: number | undefined
    async function poll(post: boolean) {
      try {
        const data = await read<CoverStatus>(post && attempt < 0 ? '?full=1' : '', c.signal, post ? 'POST' : 'GET')
        if (c.signal.aborted) return
        timer = undefined
        set(data)
        if (data.progress) timer = window.setTimeout(() => void poll(false), 2000)
      } catch (e) {
        if (!c.signal.aborted) fail(String(e))
      }
    }
    fail('')
    void poll(attempt !== 0)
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
  useEffect(() => {
    if (!query) return
    const c = new AbortController()
    show(undefined)
    select('')
    fail('')
    const timer = setTimeout(() => {
      void read<CoverPage>('?' + new URLSearchParams({ ...query, page: String(query.page), view: 'list' }), c.signal)
        .then(show)
        .catch((e) => {
          if (!c.signal.aborted) fail(e.message)
        })
    }, 220)
    return () => {
      clearTimeout(timer)
      c.abort()
    }
  }, [query, report?.at, live?.version])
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
          {bad ? (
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
            disabled={!!status.progress && !error}
            onClick={() => refresh((a) => Math.abs(a) + 1)}
          >
            <Ic name="refresh" />
            {status.progress ? '检查中' : report ? '增量检查' : '首次检查'}
          </button>
        </div>
        {status.progress && (
          <p role="status">
            已核对 {status.progress.done} / {status.progress.total}
          </p>
        )}
        {(error || status.error) && <p role="alert">{error || status.error}</p>}
        {!!live?.pending && <p className="muted">{live.pending} 条变动待检查</p>}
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
                disabled={!!status.progress}
                onClick={() => refresh((a) => -Math.abs(a) - 1)}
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
                  {(r.pending || (!!r.size && r.mime)) && <img loading="lazy" alt="" src={image(r.uid, r.bid)} />}
                  <span>
                    <strong>
                      {r.title || '未找到番名'} #{r.bid}
                    </strong>
                    <br />
                    {r.source} {r.uid ? '· ' + r.name + ' #' + r.uid : ''} {r.change}
                    <br />
                    {r.mime.slice(6).toUpperCase()} {r.dimensions} {r.size ? size(r.size) : ''}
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
                </button>
                {id === selected && <Detail row={r} />}
              </article>
            )
          })}
          {page && !page.users.length && !page.rows.length && <span>没有匹配记录</span>}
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
