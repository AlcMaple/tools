import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { SOURCES, type SourceBinding, type SourceId, type WatchMode } from '../api'
import { Ic, Spinner } from '../SketchIcon'
import { toast } from '../Toast'
import { externalWatchHref, useExternalWatch } from '../externalWatch'
import { episodeLabel, specialAt, type EpisodeLayout } from '../../shared/episode-layout'
import { sourceEp } from './common'

export type WatchChoice = {
  ep: number
  onPick: (source: SourceId, mode: WatchMode, rebind?: boolean) => void
}

type WatchOptions = WatchChoice & {
  next?: WatchChoice
  layout?: EpisodeLayout
  bound: Partial<Record<SourceId, SourceBinding>>
}

// 卡片的旋转会让 fixed 遮罩以卡片为包含块；弹窗挂到 body，避免被压窄或裁切
export function WatchSourceDialog({ layout, bound, title, onClose, next, ...current }: WatchOptions & {
  title?: string
  onClose: () => void
}): JSX.Element {
  const [nextSelected, setNextSelected] = useState(false)
  const { ep, onPick } = nextSelected && next ? next : current
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const choose = (source: SourceId, mode: WatchMode): void => { onClose(); onPick(source, mode) }
  const rebind = (source: SourceId): void => { onClose(); onPick(source, 'online', true) }
  return createPortal(
        <div
          className="dlg-backdrop open"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose()
          }}
        >
          <div role="dialog" aria-modal="true" aria-label="挑个播放源" className="dlg dlg-wsrc">
            <span className="tape tl teal" />
            <button type="button" className="dlg-close" onClick={() => onClose()} aria-label="关闭" title="关闭">
              <Ic name="x" cls="ic" />
            </button>
            {next ? (
              <>
                <h3 className="dlg-title">接着看哪一话？</h3>
                <div className="wsrc-episodes" role="group" aria-label="播放集数">
                  <button type="button" aria-pressed={!nextSelected} onClick={() => setNextSelected(false)}>第 {current.ep} 话</button>
                  <button type="button" aria-pressed={nextSelected} onClick={() => setNextSelected(true)}>第 {next.ep} 话</button>
                </div>
              </>
            ) : (
              <>
                <h3 className="dlg-title">{title && `${title} · `}要看{specialAt(layout, ep) ? episodeLabel(layout, ep) : `第 ${ep} 话`}啦</h3>
                <p className="dlg-sub">从哪儿看呀……笨、笨蛋，才不是催你。挑个源，再挑「在纱雾这儿看」还是「跳去源站」</p>
              </>
            )}
            <div className="wsrc-list">
              {SOURCES.map((s) => {
                const b = bound[s.id]
                return (
                  <div key={s.id} className="wsrc-grp">
                    <div className="wsrc-head">
                      <span className="wsrc-name">{s.label}</span>
                      {b
                        ? (
                          <>
                            <span className="wsrc-bound" title={`已认作《${b.name}》`}>《{b.name}》{sourceEp(ep, b) !== ep ? ` 第 ${sourceEp(ep, b)} 集` : ''}</span>
                            <button type="button" className="wsrc-relink" onClick={() => rebind(s.id)} title="认错了？重新挑一个">
                              不对，重认
                            </button>
                          </>
                        )
                        : <em className="wsrc-tag">还没认出来</em>}
                    </div>
                    <div className="wsrc-btns">
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => choose(s.id, 'online')}>
                        <Ic name="play" cls="ic ic-sm" />
                        在纱雾这儿看
                      </button>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => choose(s.id, 'source')}>
                        <Ic name="external" cls="ic ic-sm" />
                        跳去源站看
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>,
    document.body,
  )
}

export function ContinueWatchAction({ bgmId, label, ep, layout, bound, locating, onOpen, onPick, next, className = 'btn btn-sm btn-primary' }: WatchOptions & {
  bgmId?: number
  className?: string
  label: string
  locating: boolean
  onOpen?: () => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const external = useExternalWatch()
  if (bgmId && bgmId > 0 && external.phase === 'ready' && external.ids.has(bgmId)) {
    return <a className={className} href={externalWatchHref(bgmId, ep)} target="_blank" rel="noreferrer" title={`观看第 ${ep} 集`}>
      <Ic name="play" cls="ic ic-sm" /><span>{label}</span>
    </a>
  }
  const waiting = !!bgmId && external.phase === 'loading'
  const failed = !!bgmId && external.phase === 'error'
  return <>
    <button type="button" className={className} disabled={locating || waiting} onClick={failed ? () => { toast(external.error, { err: true }); external.retry() } : onOpen ?? (() => setOpen(true))} title={failed ? '读取观看链接失败，点击重新读取' : `挑个源看${specialAt(layout, ep) ? episodeLabel(layout, ep) : `第 ${ep} 话`}`}>
      {locating || waiting ? <Spinner size={12} /> : <Ic name="play" cls="ic ic-sm" />}
      <span>{locating ? '找片源中…' : waiting ? '读取中…' : failed ? '重新读取' : label}</span>
    </button>
    {open && <WatchSourceDialog key={next?.ep} ep={ep} next={next} layout={layout} bound={bound} onClose={() => setOpen(false)} onPick={onPick} />}
  </>
}
