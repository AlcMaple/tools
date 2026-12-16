import { ask, discard } from './ConfirmAction'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { EXTERNAL_WATCH_MAX_EPISODES, EXTERNAL_WATCH_MAX_URL_LENGTH, createWatchPreview, externalWatchUrl, type ExternalWatchConfig } from '../shared/external-watch'
import { ExternalWatchConflict, fetchExternalWatch, saveExternalWatch } from './externalWatch'
import { Ic, Spinner } from './SketchIcon'
import { toast } from './Toast'

const PAGE_SIZE = 20
export const EXTERNAL_WATCH_EDIT_LABEL = '设置在线观看'

interface ExternalWatchTarget { bgmId: number; title: string; season?: string }

export function ExternalWatchEditButton({ bgmId, title, season, onCover = false }: ExternalWatchTarget & { onCover?: boolean }): JSX.Element | null {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  if (!Number.isSafeInteger(bgmId) || bgmId < 1) return null
  return <>
    <button
      ref={trigger}
      type="button"
      className={onCover ? 'external-watch-cover-btn' : 'btn btn-sm external-watch-trigger'}
      title={EXTERNAL_WATCH_EDIT_LABEL}
      aria-label={onCover ? EXTERNAL_WATCH_EDIT_LABEL : undefined}
      aria-haspopup="dialog"
      onClick={() => setOpen(true)}
    >
      <Ic name={onCover ? 'pencil' : 'external'} cls={onCover ? 'ic' : 'ic ic-sm'} />
      {!onCover && EXTERNAL_WATCH_EDIT_LABEL}
    </button>
    {open && <CatalogExternalWatch bgmId={bgmId} title={title} season={season} onClose={() => {
      setOpen(false)
      trigger.current?.focus({ preventScroll: true })
    }} />}
  </>
}

export function CatalogExternalWatch({ bgmId, title, season, onClose }: ExternalWatchTarget & { onClose: () => void }): JSX.Element {
  const baseline = useRef<ExternalWatchConfig | null>(null)
  const [config, setConfig] = useState<ExternalWatchConfig | null>(null)
  const [total, setTotal] = useState('')
  const [page, setPage] = useState(0)
  const [jump, setJump] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const links = config?.links
  const preview = useMemo(createWatchPreview, [])
  const resolve = useMemo(() => preview(links ?? {}), [preview, links])

  useEffect(() => {
    const controller = new AbortController()
    fetchExternalWatch(bgmId, controller.signal, season).then(value => {
      baseline.current = value
      setConfig(value)
      setTotal(String(value.total))
      setError(value.episodeWarning ?? '')
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '读取失败')
    })
    return () => controller.abort()
  }, [bgmId, season])

  const count = Math.max(1, Math.min(EXTERNAL_WATCH_MAX_EPISODES, Math.floor(Number(total) || 1)))
  const lastPage = Math.floor((count - 1) / PAGE_SIZE)
  const shownPage = Math.min(page, lastPage)
  const first = shownPage * PAGE_SIZE + 1
  const episodes = Array.from({ length: Math.min(PAGE_SIZE, count - first + 1) }, (_, index) => first + index)

  const original = baseline.current
  const changed = original && config ? [...new Set([...Object.keys(original.links), ...Object.keys(config.links)])]
    .filter(key => original.links[Number(key)] !== config.links[Number(key)]).length : 0
  const dirty = changed > 0 || (original && Number(total) !== original.total)
  const close = async (): Promise<void> => {
    if (!busy && (!dirty || await discard())) onClose()
  }

  const save = async (): Promise<void> => {
    if (!config || busy) return
    const value = Number(total)
    if (!Number.isSafeInteger(value) || value < 1 || value > EXTERNAL_WATCH_MAX_EPISODES) {
      setError(`总集数须在 1–${EXTERNAL_WATCH_MAX_EPISODES} 之间`)
      return
    }
    const overwrites = original && (value !== original.total
      || Object.keys(original.links).some(key => original.links[Number(key)] !== config.links[Number(key)]))
    if (overwrites && !await ask('更新在线观看设置？', `《${title}》将设为 ${value} 集${changed ? '，修改或清除 ' + changed + ' 集的手填链接' : ''}，对全站生效`, '保存设置', false, '继续编辑')) return
    setBusy(true); setError('')
    try {
      const saved = await saveExternalWatch(bgmId, { ...config, total: value }, season)
      const keptIndex = !saved.episodeWarning && saved.catalogEpisodes !== undefined && saved.catalogEpisodes !== value
      onClose()
      toast(saved.episodeWarning ? `在线观看设置已保存，${saved.episodeWarning}` : keptIndex ? '在线观看设置已保存，作品详情沿用 Bangumi 集数' : '在线观看设置已保存')
    } catch (reason) {
      const base = baseline.current
      if (!(reason instanceof ExternalWatchConflict) || !base) {
        setError(reason instanceof Error ? reason.message : '保存失败')
        return
      }
      try {
        const latest = await fetchExternalWatch(bgmId, new AbortController().signal, season)
        const merged = { ...latest.links }
        const conflicts: string[] = []
        // 只重放本地相对打开时的改动，不能把他人刚补的集数整包覆盖
        for (const key of new Set([...Object.keys(base.links), ...Object.keys(config.links)])) {
          const local = config.links[key]
          if (local === base.links[key]) continue
          if (merged[key] !== base.links[key] && merged[key] !== local) conflicts.push(`第 ${key} 集`)
          if (local === undefined) delete merged[key]
          else merged[key] = local
        }
        if (value === base.total) setTotal(String(latest.total))
        else if (latest.total !== base.total && latest.total !== value) conflicts.push('总集数')
        baseline.current = latest
        setConfig({ ...latest, links: merged })
        const detail = conflicts.length ? `，${conflicts.slice(0, 3).join('、')}${conflicts.length > 3 ? '等' : ''}有冲突，保留了你的输入` : ''
        setError(`其他管理员已修改链接，已合并最新内容${detail}，请核对后再保存`)
      } catch (readError) {
        setError(`链接版本冲突，读取最新内容失败：${readError instanceof Error ? readError.message : String(readError)}`)
      }
    } finally { setBusy(false) }
  }

  return createPortal(
    <div className="dlg-backdrop open" onMouseDown={event => { if (event.target === event.currentTarget) void close() }}>
      <div className="dlg external-watch-edit" role="dialog" aria-modal="true" aria-label={EXTERNAL_WATCH_EDIT_LABEL} onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        void close()
      }}>
        <button type="button" className="dlg-close" disabled={busy} onClick={() => void close()} aria-label="关闭" autoFocus><Ic name="x" cls="ic" /></button>
        <h3 className="dlg-title">{EXTERNAL_WATCH_EDIT_LABEL}</h3>
        <p className="dlg-sub">{title}</p>
        {!config ? error ? <p className="form-note err" role="alert">{error}</p> : <div className="external-watch-loading"><Spinner size={24} /></div> : <>
          <div className="external-watch-toolbar">
            <label className="external-watch-total">总集数 <input type="number" min="1" max={EXTERNAL_WATCH_MAX_EPISODES} value={total} disabled={busy} onChange={event => setTotal(event.target.value)} /></label>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy || !Object.keys(config.links).length} onClick={() => setConfig({ ...config, links: {} })}>清空全部链接</button>
          </div>
          <p className="external-watch-hint">填写每集链接后会自动推测后续集数，请核对</p>
          <div className="external-watch-list">
            {episodes.map(episode => {
              const key = String(episode)
              const manual = Object.hasOwn(config.links, key)
              const inferred = manual ? null : resolve(episode)
              const value = manual ? config.links[key] : inferred?.url ?? ''
              const usable = externalWatchUrl(value)
              return <div className="external-watch-row" key={episode}>
                <label className="external-watch-episode" htmlFor={`external-watch-${episode}`}>第 {episode} 集 <span className="external-watch-kind">{manual ? value ? '手动' : '已留空' : inferred ? '自动推测' : ''}</span></label>
                <div className="external-watch-input">
                  <input id={`external-watch-${episode}`} type="url" value={value} maxLength={EXTERNAL_WATCH_MAX_URL_LENGTH} placeholder="粘贴观看链接" disabled={busy} onChange={event => setConfig({ ...config, links: { ...config.links, [key]: event.target.value } })} />
                </div>
                {manual ? <button type="button" className="btn btn-sm btn-ghost" disabled={busy} aria-label={`恢复第 ${episode} 集的自动推测`} onClick={() => { const next = { ...config.links }; delete next[key]; setConfig({ ...config, links: next }) }}>恢复</button> :
                  usable ? <a className="btn btn-sm btn-ghost" href={usable} target="_blank" rel="noreferrer" aria-label={`查看第 ${episode} 集`}>查看</a> : <span />}
              </div>
            })}
          </div>
          <div className="external-watch-pagination">
            <button type="button" className="btn btn-sm" disabled={shownPage === 0 || busy} onClick={() => setPage(shownPage - 1)}>上一页</button>
            <span>{first}–{Math.min(count, first + PAGE_SIZE - 1)} / {count} 集</span>
            <button type="button" className="btn btn-sm" disabled={shownPage >= lastPage || busy} onClick={() => setPage(shownPage + 1)}>下一页</button>
            <label>跳到 <input type="number" min="1" max={count} value={jump} onChange={event => setJump(event.target.value)} aria-label="跳到第几集" /></label>
            <button type="button" className="btn btn-sm" disabled={busy || !Number.isSafeInteger(Number(jump)) || Number(jump) < 1 || Number(jump) > count} onClick={() => setPage(Math.floor((Number(jump) - 1) / PAGE_SIZE))}>前往</button>
          </div>
          <p className={`form-note err external-watch-error${error ? '' : ' is-empty'}`} aria-live="polite">{error || ' '}</p>
          <button type="button" className="btn btn-primary btn-block" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存链接'}</button>
        </>}
      </div>
    </div>, document.body,
  )
}
