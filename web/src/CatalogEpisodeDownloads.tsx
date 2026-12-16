import { ask } from './ConfirmAction'
import { useMemo, useRef, useState } from 'react'
import { episodeDownloadResolver, MAX_DOWNLOAD_EPISODES, type EpisodeDownloadPlan } from '../shared/catalog-downloads'
import { DownloadConflict } from './api'
import { useDownloadDraft, type DownloadExit } from './DownloadExit'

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
    const keys = new Set([...Object.keys(original.links), ...Object.keys(next?.links ?? {})])
    const count = [...keys].filter(key => original.links[Number(key)] !== next?.links[Number(key)]).length
    const action = next ? '保存逐集直链' : '清除逐集直链'
    if (busy) return
    const overwrites = !next || next.total !== original.total || next.infer !== original.infer
      || Object.keys(original.links).some(key => original.links[Number(key)] !== next.links[Number(key)])
    if (overwrites && !await ask(action + '？', `将${next ? '更新' : '清除'} ${count} 集的手填设置${next ? '，总集数设为 ' + next.total : ''}，影响所有用户的下载列表`, action, !next)) return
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
