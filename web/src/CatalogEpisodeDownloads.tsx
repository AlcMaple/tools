import { useEffect, useMemo, useRef, useState } from 'react'
import { episodeDownloadResolver, MAX_DOWNLOAD_EPISODES, type EpisodeDownloadPlan } from '../shared/catalog-downloads'
import { DownloadConflict, requestEpisodeArchiveUrl } from './api'
import { useDownloadDraft, type DownloadExit } from './DownloadExit'
import { Ic } from './SketchIcon'

const PAGE_SIZE = 20

export function EpisodeLinksEditor({ exit, initial, onSave, onCancel }: {
  exit: DownloadExit
  initial: EpisodeDownloadPlan
  onSave: (plan: EpisodeDownloadPlan | null) => Promise<void>
  onCancel: () => void
}): JSX.Element {
  const [plan, setPlan] = useState(initial)
  const [page, setPage] = useState(0)
  const [jump, setJump] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const original = useRef(initial).current
  useDownloadDraft(exit, plan.total !== original.total || plan.infer !== original.infer
    || JSON.stringify(plan.links) !== JSON.stringify(original.links), busy)
  const count = Math.max(1, Math.min(Math.trunc(plan.total) || 1, MAX_DOWNLOAD_EPISODES))
  const lastPage = Math.floor((count - 1) / PAGE_SIZE)
  const shownPage = Math.min(page, lastPage)
  const first = shownPage * PAGE_SIZE + 1
  const last = Math.min(count, first + PAGE_SIZE - 1)
  const resolve = useMemo(() => episodeDownloadResolver(plan), [plan])

  async function save(next: EpisodeDownloadPlan | null): Promise<void> {
    setBusy(true)
    setError('')
    try { await onSave(next) }
    catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存逐集直链')
      setConflict(cause instanceof DownloadConflict)
    } finally { setBusy(false) }
  }

  return <form className="download-editor" onSubmit={event => { event.preventDefault(); void save(plan) }}>
    <h3>逐集设置下载</h3>
    <div className="download-actions">
      <label className="external-watch-total">总集数<input type="number" required min={1} max={MAX_DOWNLOAD_EPISODES} value={plan.total || ''}
        onChange={event => setPlan({ ...plan, total: Number(event.target.value) })} disabled={busy} /></label>
      <label className="row small"><input type="checkbox" checked={plan.infer} onChange={event => setPlan({ ...plan, infer: event.target.checked })} disabled={busy} />自动补齐缺失集数</label>
    </div>
    {plan.infer && <p className="muted small">至少填两集直链，推测结果会显示在对应输入框里</p>}
    <div>
      {Array.from({ length: last - first + 1 }, (_, offset) => first + offset).map(episode => {
        const saved = plan.links[episode]
        const suggested = saved === undefined && resolve(episode)
        const label = saved === undefined ? suggested ? '自动推测' : '' : saved ? '手动' : '已留空'
        return <div key={episode} className="external-watch-row">
          <label htmlFor={`download-episode-${episode}`} className="external-watch-episode">第 {episode} 集 <span className="external-watch-kind">{label}</span></label>
          <span className="external-watch-input"><input id={`download-episode-${episode}`} type="text" inputMode="url" value={saved ?? (suggested ? suggested.url : '')}
            data-inferred={!!suggested} maxLength={8192} spellCheck={false} placeholder="HTTPS 文件直链" disabled={busy}
            onChange={event => setPlan({ ...plan, links: { ...plan.links, [episode]: event.target.value } })} /></span>
          {saved !== undefined && <button className="btn btn-sm btn-ghost" type="button" aria-label={`清除第 ${episode} 集的手填值`} disabled={busy} onClick={() => {
            const links = { ...plan.links }
            delete links[episode]
            setPlan({ ...plan, links })
          }}>恢复</button>}
        </div>
      })}
    </div>
    {lastPage > 0 && <div className="download-actions external-watch-pagination">
      <button className="btn btn-sm" type="button" disabled={busy || shownPage === 0} onClick={() => setPage(shownPage - 1)}>上一页</button>
      <span>{first}–{last} / {count} 集</span>
      <button className="btn btn-sm" type="button" disabled={busy || shownPage === lastPage} onClick={() => setPage(shownPage + 1)}>下一页</button>
      <label>跳到第<input type="number" min={1} max={count} aria-label="跳到第几集" value={jump} onChange={event => setJump(event.target.value)} />集</label>
      <button className="btn btn-sm" type="button" disabled={busy || !Number.isSafeInteger(Number(jump)) || Number(jump) < 1 || Number(jump) > count}
        onClick={() => setPage(Math.floor((Number(jump) - 1) / PAGE_SIZE))}>前往</button>
    </div>}
    <div className="download-actions download-save">
      {error && <p role="alert" className="download-notice">{error}</p>}
      <button type="submit" className="btn btn-primary" disabled={busy || conflict}>保存逐集直链</button>
      <button type="button" className="btn" onClick={onCancel} disabled={busy}>取消</button>
      {Object.keys(initial.links).length > 0 && <button type="button" className="download-text" disabled={busy || conflict} onClick={() => void save(null)}>清除逐集直链</button>}
    </div>
  </form>
}

export function EpisodeArchiveAction({ id, season, count }: { id: number; season?: string; count: number }): JSX.Element {
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(true)
  const [ticket, setTicket] = useState<{ url: string; expiresAt: number } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    setBusy(true)
    setError('')
    void requestEpisodeArchiveUrl(id, controller.signal, season).then(result => {
      if (controller.signal.aborted) return
      if (result.expiresAt <= Date.now()) throw new Error('下载链接已过期')
      setTicket(result)
      timer = setTimeout(() => setTicket(null), result.expiresAt - Date.now())
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '整季下载链接准备失败')
    }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => { controller.abort(); clearTimeout(timer) }
  }, [id, season, attempt])

  return <div className="download-actions download-archive">
    {ticket ? <a href={ticket.url} className="btn btn-primary btn-sm" download><Ic name="download" cls="ic ic-sm" />下载整季 ZIP</a>
      : <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setAttempt(attempt + 1)}>{busy ? '正在准备整季下载' : '准备整季下载'}</button>}
    <span className="muted small">{count} 集</span>
    {error && <span className="download-notice" role="status">{error}</span>}
  </div>
}
