import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEventHandler, type MutableRefObject } from 'react'
import { createPortal } from 'react-dom'
import type { episodeChapter } from '../../shared/episode-layout'
import { Ic } from '../SketchIcon'

type Preview = { position: number; anchor: HTMLButtonElement }
type Chapter = ReturnType<typeof episodeChapter>

export function EpisodeChapterContent({ chapter, status, note }: { chapter: Chapter; status?: string; note?: string }): JSX.Element {
  const { label, detail, special } = chapter
  const name = detail?.name || (detail?.nameCn ? undefined : special?.title) || detail?.nameCn
  const zh = detail?.nameCn && detail.nameCn !== name ? detail.nameCn : ''
  const airdate = detail?.airdate && detail.airdate !== '0000-00-00' ? detail.airdate : ''
  const duration = detail?.duration.replace(/^00:(\d\d:\d\d)$/, '$1')
  return <>
    <div className="ge-tip-head"><b>{label}</b>{name && <span>{name}</span>}</div>
    {(zh || airdate || duration) && <dl>
      {zh && <><dt>中文标题</dt><dd>{zh}</dd></>}
      {airdate && <><dt>首播</dt><dd>{airdate}</dd></>}
      {duration && <><dt>时长</dt><dd>{duration}</dd></>}
    </dl>}
    {(status || (!name && !airdate && !duration)) && <p>{status || '暂无章节资料'}</p>}
    {note && <p className="ge-tip-note"><b>我的备注</b>{note}</p>}
  </>
}

export function EpisodeMarkAction({ marked, onClick }: { marked: boolean; onClick: MouseEventHandler<HTMLButtonElement> }): JSX.Element {
  return <div className="ge-panel-actions">
    <button type="button" className="ge-action ge-action-primary ge-chapter-mark" onClick={onClick}>
      <Ic name="star" cls="ic ic-sm" /> {marked ? '取消点亮' : '点亮这集'}
    </button>
  </div>
}

function EpisodeTip({ id, preview, chapter, status, note, marked, onMark, onEnter, onLeave }: {
  id: string; preview: Preview; chapter: Chapter; status?: string; note?: string
  marked: boolean; onMark: () => void; onEnter: () => void; onLeave: () => void
}): JSX.Element {
  const tip = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; nub: number; above: boolean }>()
  useLayoutEffect(() => {
    const place = (): void => {
      if (!tip.current) return
      const b = preview.anchor.getBoundingClientRect(), box = tip.current.getBoundingClientRect()
      const cx = (b.left + b.right) / 2
      const dlg = preview.anchor.closest('.dlg')?.getBoundingClientRect()
      const inside = dlg && dlg.width >= box.width + 16
      const left = Math.max(inside ? dlg.left + 8 : 8, Math.min(cx - 15, (inside ? dlg.right : document.documentElement.clientWidth) - box.width - 8))
      const above = b.bottom + box.height + 8 > window.innerHeight && b.top > window.innerHeight - b.bottom
      const top = Math.max(6, Math.min(above ? b.top - box.height - 6 : b.bottom + 6, window.innerHeight - box.height - 6))
      setPos({ left, top, above, nub: Math.max(9, Math.min(box.width - 9, cx - left)) })
    }
    place()
    const dialog = preview.anchor.closest('.dlg')
    dialog?.addEventListener('animationend', place)
    return () => dialog?.removeEventListener('animationend', place)
  }, [preview, chapter, status, note, marked])
  return createPortal(
    <div ref={tip} className="ge-tip" id={id} role="group" aria-label={`${chapter.label} 章节资料`} data-above={pos?.above}
      style={{ left: pos?.left, top: pos?.top, visibility: pos ? undefined : 'hidden', '--tip-x': `${pos?.nub ?? 15}px` } as CSSProperties}
      onPointerEnter={onEnter} onPointerLeave={onLeave}>
      <div id={`${id}-description`} className="ge-tip-content custom-scrollbar">
        <EpisodeChapterContent chapter={chapter} status={status} note={note} />
      </div>
      <EpisodeMarkAction marked={marked} onClick={onMark} />
    </div>, preview.anchor.closest('.dlg-backdrop') ?? document.body)
}

export function EpisodeGrid({ chapters, status, marked, notes, onToggle, onInspect, inspected, panelId, dismissTip }: {
  chapters: Chapter[]; status?: string
  marked: ReadonlySet<number>; notes: Record<number, string>; onToggle: (position: number, trigger: HTMLButtonElement) => void
  onInspect: (position: number, trigger: HTMLButtonElement) => void; inspected?: number; panelId: string
  dismissTip: MutableRefObject<(() => void) | null>
}): JSX.Element {
  const [preview, setPreview] = useState<Preview | null>(null)
  const hideTimer = useRef(0)
  const mouse = useRef({ x: -1, y: -1 }), dismissedAt = useRef<{ x: number; y: number } | null>(null)
  const press = useRef<{ id: number; position: number; start: number; x: number; y: number; ignored: boolean } | null>(null)
  const tipId = useId()
  const cancelHide = (): void => window.clearTimeout(hideTimer.current)
  const dismiss = (): void => {
    window.clearTimeout(hideTimer.current)
    if (document.activeElement?.closest('.ge-tip')?.id === tipId) preview?.anchor.focus({ preventScroll: true })
    dismissedAt.current = mouse.current
    setPreview(null)
  }
  const leave = (): void => {
    cancelHide()
    hideTimer.current = window.setTimeout(() => setPreview(null), 110)
  }
  const show = (position: number, anchor: HTMLButtonElement): void => {
    cancelHide()
    setPreview({ position, anchor })
  }
  const mouseOver = (n: number, anchor: HTMLButtonElement, x: number, y: number): void => {
    mouse.current = { x, y }
    // 浮层消失后鼠标下方的按钮会收到一次合成 enter，不要在原位置重新弹开
    if (dismissedAt.current?.x === x && dismissedAt.current.y === y) return
    dismissedAt.current = null
    cancelHide()
    if (preview?.position !== n) show(n, anchor)
  }
  useEffect(() => () => window.clearTimeout(hideTimer.current), [])
  useLayoutEffect(() => {
    if (!preview) return
    const close = (): void => setPreview(null)
    dismissTip.current = dismiss
    const remember = (e: PointerEvent): void => { if (e.pointerType === 'mouse') mouse.current = { x: e.clientX, y: e.clientY } }
    const onDown = (e: PointerEvent): void => {
      if (!(e.target instanceof Element) || (!preview.anchor.contains(e.target) && !e.target.closest('.ge-tip'))) close()
    }
    window.addEventListener('pointermove', remember, true)
    window.addEventListener('pointerdown', onDown, true)
    const onScroll = (event: Event): void => {
      if (event.target instanceof Element && event.target.closest('.ge-tip')?.id === tipId) return
      close()
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    return () => {
      dismissTip.current = null
      window.removeEventListener('pointermove', remember, true)
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
    }
  }, [preview, dismissTip])

  const active = preview && chapters[preview.position - 1]
  return <div className="ge-grid" role="group" aria-label="全部章节">
    {chapters.map(({ position: n, special, sort, label }, index) => {
      const firstSpecial = Boolean(special && !chapters[index - 1]?.special)
      return <span key={n} className={`ge-cell${firstSpecial ? ' ge-sp-start' : ''}`}>
        {firstSpecial && <span className="ge-sp-label" aria-hidden="true">SP</span>}
        <button type="button" className={`ge-ep${marked.has(n) ? ' on' : ''}`}
        data-position={n} data-special={special ? '' : undefined} aria-label={label}
        aria-pressed={marked.has(n)} aria-describedby={preview?.position === n ? `${tipId}-description` : undefined}
        onPointerEnter={e => { if (e.pointerType === 'mouse') mouseOver(n, e.currentTarget, e.clientX, e.clientY) }}
        onPointerLeave={e => { if (e.pointerType === 'mouse') leave() }}
        onFocus={e => {
          if (e.currentTarget.matches(':focus-visible') && window.matchMedia('(hover: hover)').matches) show(n, e.currentTarget)
        }}
        onBlur={e => {
          if (!(e.relatedTarget instanceof Element) || e.relatedTarget.closest('.ge-tip')?.id !== tipId) setPreview(null)
        }}
        onPointerDown={e => {
          if (!e.isPrimary) return
          press.current = e.pointerType === 'mouse' ? null : {
            position: n, id: e.pointerId, start: e.timeStamp, x: e.clientX, y: e.clientY, ignored: false,
          }
        }}
        onPointerMove={e => {
          if (e.pointerType === 'mouse') mouseOver(n, e.currentTarget, e.clientX, e.clientY)
          const activePress = press.current
          if (activePress?.id === e.pointerId && Math.hypot(e.clientX - activePress.x, e.clientY - activePress.y) > 10) activePress.ignored = true
        }}
        onPointerUp={e => {
          const activePress = press.current
          if (activePress?.id === e.pointerId && e.timeStamp - activePress.start >= 450) activePress.ignored = true
        }}
        onPointerCancel={e => {
          if (press.current?.id === e.pointerId) press.current.ignored = true
        }}
        onContextMenu={e => { if (press.current?.position === n) e.preventDefault() }}
        onKeyDown={() => { press.current = null }}
        onClick={e => {
          const ignored = press.current?.position === n && press.current.ignored
          press.current = null
          if (!ignored) onToggle(n, e.currentTarget)
        }}
        >
          {String(sort).padStart(2, '0')}{marked.has(n) && notes[n] && <span className="ge-ep-dot" />}
        </button>
        <button type="button" className="ge-ep-info" aria-label={`查看 ${label} 的章节资料`}
          aria-expanded={inspected === n} aria-controls={inspected === n ? panelId : undefined}
          onClick={e => onInspect(n, e.currentTarget)}>
          <Ic name="doc" cls="ic ic-sm" />
        </button>
      </span>
    })}
    {preview && active && <EpisodeTip id={tipId} preview={preview} chapter={active}
      status={status} note={notes[preview.position]} marked={marked.has(preview.position)}
      onMark={() => { onToggle(preview.position, preview.anchor); dismiss() }} onEnter={cancelHide} onLeave={leave} />}
  </div>
}
