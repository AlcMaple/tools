import { EpisodeTimes } from './tracks/EpisodeTimes'
import { ActionDialog } from './ConfirmAction'
// 鉴赏神回弹窗 —— 参考桌面端 GoodEpisodesEditor，网页版重画成手帐纸片风格。
//
// 语义跟桌面端对齐（都是踩过坑定下来的，别改）：
//   - 数据是具体集号数组，不是计数；普通点亮和取消即时写回。有备注或时间段的取消须先确认，以免误删。
//   - 总集数未知（连载中）时网格上限取 max(当前观看集, 已标最高集, 1)，看到哪显示到哪，
//     不给「+N 扩展」按钮 —— 鉴赏神回语义上必须先看过那一集才能标。
//   - 取消标记会连带清掉那一集的备注和时间段，不留孤儿。
//
// 备注编辑：不用悬浮气泡（试过，锚定位置在弹窗里飘、点哪都可能溢出，还挡住内容）。
// 备注采用短 debounce 而不是只等失焦：切换集数或关闭弹窗前也要保住最后一笔，
// 同时避免每个字符都单独发请求；跟「全部集数」的网格点亮/取消仍是两个模式。
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { fetchTrackChapters, type Track } from './api'
import { EpisodeChapterContent, EpisodeGrid, EpisodeMarkAction } from './tracks/EpisodeGrid'
import { applyGoodEpisodeEdit, goodEpisodeLimit, GOOD_EPISODE_NOTE_MAX_LENGTH, type GoodEpisodeEdit } from '../shared/good-episodes'
import { Ic } from './SketchIcon'
import { toast } from './Toast'
import { episodeChapter, episodeLabel, specialAt, type EpisodeDetails } from '../shared/episode-layout'

type ViewMode = 'all' | 'marked'
type Chapter = ReturnType<typeof episodeChapter>
type EpisodeTool = { kind: 'jump' } | { kind: 'range'; start?: string }
type EpisodePanel = EpisodeTool | { kind: 'chapter'; position: number }
type EpisodeRemoval = { kind: 'all'; trigger: HTMLButtonElement } | { kind: 'single'; position: number; trigger: HTMLButtonElement }

function findChapterPosition(input: FormDataEntryValue | null, chapters: Chapter[]): number | undefined {
  const match = typeof input === 'string' && /^(?:(EP|SP)\s*)?(\d+(?:[.,]\d+)?)$/i.exec(input.trim())
  if (!match) return
  const sort = Number(match[2].replace(',', '.'))
  const special = match[1]?.toUpperCase() === 'SP'
  const candidates = chapters.filter(chapter => Boolean(chapter.special) === special && chapter.sort === sort)
  if (candidates.length === 1) return candidates[0].position
}

function EpisodeToolForm({ tool, chapters, onJump, onRange }: {
  tool: EpisodeTool; chapters: Chapter[]; onJump: (position: number) => void; onRange: (start: number, end: number) => void
}): JSX.Element {
  const [error, setError] = useState('')
  const isRange = tool.kind === 'range'
  const hasSpecials = Boolean(chapters[chapters.length - 1]?.special)
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const start = findChapterPosition(fields.get('start'), chapters)
    if (start == null) { setError(isRange ? '找不到指定的起始集' : '找不到这一集'); return }
    if (!isRange) { onJump(start); return }
    const end = findChapterPosition(fields.get('end'), chapters)
    if (end == null) { setError('找不到指定的结束集'); return }
    if (end < start) { setError('结束集要在起始集之后'); return }
    onRange(start, end)
  }
  return <form className="ge-tool-form" onSubmit={submit} onInput={() => setError('')}>
    <div className="ge-tool-fields">
      <label>{isRange ? '起始集' : '集号'}
        <input name="start" inputMode={hasSpecials ? 'text' : 'decimal'} autoComplete="off"
          defaultValue={isRange ? tool.start : undefined} placeholder={hasSpecials ? '如 2 或 SP 1' : undefined} />
      </label>
      {isRange && <label>结束集
        <input name="end" inputMode={hasSpecials ? 'text' : 'decimal'} autoComplete="off"
          placeholder={hasSpecials ? '如 12 或 SP 2' : undefined} />
      </label>}
    </div>
    <div className="ge-tool-actions">
      <span className="ge-tool-error" role="status">{error}</span>
      <button className="ge-action ge-action-primary" type="submit">{isRange ? '点亮整段' : '跳到这集'}</button>
    </div>
  </form>
}

export function GoodEpisodesModal({
  t,
  saving,
  syncIssue,
  onEdit,
  onClose,
}: {
  t: Track
  saving: boolean
  syncIssue?: { reason: string; uncertain: boolean }
  onEdit: (track: Track, edit: GoodEpisodeEdit) => boolean
  onClose: () => void
}): JSX.Element {
  const [view, setView] = useState<ViewMode>('all')
  const [panel, setPanel] = useState<EpisodePanel | null>(null)
  const [removal, setRemoval] = useState<EpisodeRemoval | null>(null)
  const panelId = useId()
  const panelNode = useRef<HTMLElement>(null)
  const panelTrigger = useRef<HTMLButtonElement | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const viewToggle = useRef<HTMLDivElement>(null)
  const focusAfterRemoval = useRef<HTMLButtonElement | null>(null)
  const dismissTip = useRef<(() => void) | null>(null)
  const [details, setDetails] = useState<EpisodeDetails>()
  const [chapterError, setChapterError] = useState('')
  useEffect(() => {
    if (t.bgmId <= 0) return
    const controller = new AbortController()
    fetchTrackChapters(t.bgmId, controller.signal).then(data => {
      if (!controller.signal.aborted) setDetails(data)
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setChapterError(error.message)
    })
    return () => controller.abort()
  }, [t.bgmId])

  const closePanel = useCallback((): void => {
    setPanel(null)
    panelTrigger.current?.focus({ preventScroll: true })
    panelTrigger.current = null
  }, [])

  useLayoutEffect(() => { if (panel) panelNode.current?.focus({ preventScroll: true }) }, [panel])
  useLayoutEffect(() => {
    const trigger = focusAfterRemoval.current
    if (removal || !trigger) return
    focusAfterRemoval.current = null
    const target = trigger.isConnected ? trigger : viewToggle.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
    target?.focus({ preventScroll: true })
  }, [removal])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.isComposing && !removal) (panel ? closePanel : dismissTip.current ?? onClose)()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [panel, closePanel, onClose, removal])

  const episodes = t.goodEpisodes
  const notes = t.goodEpisodeNotes
  const marked = useMemo(() => new Set(episodes), [episodes])
  const [draftNotes, setDraftNotes] = useState<Record<number, string>>(notes)
  const latest = useRef(t)
  const editing = useRef<HTMLTextAreaElement | null>(null)
  const pendingNotes = useRef(new Map<number, { text: string; timer: number }>())
  useLayoutEffect(() => { latest.current = t }, [t])

  const takeNoteDraft = useCallback((n: number): string | undefined => {
    const draft = pendingNotes.current.get(n)
    if (!draft) return
    window.clearTimeout(draft.timer)
    pendingNotes.current.delete(n)
    return draft.text
  }, [])

  useLayoutEffect(() => {
    let next = notes
    // 还在防抖中的草稿不该被回读盖掉，但取消标记后它也不能跟着下一次点亮回来。
    for (const [n, draft] of pendingNotes.current) {
      if (!marked.has(n)) {
        takeNoteDraft(n)
        continue
      }
      if (next === notes) next = { ...notes }
      next[n] = draft.text
    }
    // 自动保存会去掉末尾换行，继续写下一段时要保留光标处的空行
    const field = editing.current
    if (field?.isConnected) {
      const n = Number(field.dataset.episode)
      if (marked.has(n) && field.value.trim() === (next[n] ?? '')) next = { ...next, [n]: field.value }
    }
    setDraftNotes(next)
  }, [episodes, marked, notes, takeNoteDraft])

  const submit = useCallback((edit: GoodEpisodeEdit): boolean => {
    const track = latest.current
    const next = applyGoodEpisodeEdit(track, edit)
    if (next === track || !onEdit(track, edit)) return false
    // React 还没重绘时也可能收到下一次点击，它必须基于刚刚那一笔而不是上一次渲染。
    latest.current = { ...track, ...next }
    return true
  }, [onEdit])

  const maxN = goodEpisodeLimit(t.totalEpisodes, t.episode, episodes)
  const layout = t.episodeLayout
  const chapters = useMemo(() => Array.from({ length: maxN }, (_, i) => episodeChapter(i + 1, layout, details)), [maxN, layout, details])
  const chapterStatus = chapterError || (t.bgmId > 0 && !details ? '正在读取章节…' : undefined)
  const inspected = panel?.kind === 'chapter' ? chapters[panel.position - 1] : undefined

  const switchView = (next: ViewMode): void => {
    if (next === view) return
    setPanel(null)
    panelTrigger.current = null
    setView(next)
    if (body.current) body.current.scrollTop = 0
  }

  const openPanel = (next: EpisodePanel, trigger: HTMLButtonElement): void => {
    if (panel?.kind === next.kind && (next.kind !== 'chapter' || inspected?.position === next.position)) {
      closePanel()
      return
    }
    panelTrigger.current = trigger
    setPanel(next)
  }

  const jump = (position: number): void => {
    const scroller = body.current
    const target = scroller?.querySelector<HTMLButtonElement>(`[data-position="${position}"]`)
    closePanel()
    if (scroller && target) {
      const bounds = target.getBoundingClientRect()
      scroller.scrollTop += bounds.top - scroller.getBoundingClientRect().top - (scroller.clientHeight - bounds.height) / 2
      target.focus({ preventScroll: true })
    }
  }

  const setMark = (n: number, marked: boolean, trigger: HTMLButtonElement): boolean => {
    if (!marked && latest.current.goodEpisodes.includes(n) &&
      (latest.current.goodEpisodeTimes?.[n]?.length || latest.current.goodEpisodeNotes[n] || pendingNotes.current.get(n)?.text.trim())) {
      setRemoval({ kind: 'single', position: n, trigger })
      return false
    }
    const edit: GoodEpisodeEdit = marked ? { kind: 'set-mark', episode: n, marked: true }
      : { kind: 'set-mark', episode: n, marked: false, protectNote: true }
    const changed = submit(edit)
    if (changed && !marked) takeNoteDraft(n)
    return changed
  }

  const toggle = (n: number, trigger: HTMLButtonElement): boolean => setMark(n, !latest.current.goodEpisodes.includes(n), trigger)

  const finishRemoval = (confirmed: boolean): void => {
    if (!removal) return
    let trigger = removal.trigger
    if (confirmed) {
      if (removal.kind === 'all') {
        if (submit({ kind: 'clear' })) {
          for (const n of pendingNotes.current.keys()) takeNoteDraft(n)
        }
      } else if (submit({ kind: 'set-mark', episode: removal.position, marked: false })) {
        takeNoteDraft(removal.position)
        if (panel?.kind === 'chapter' && panel.position === removal.position) {
          trigger = panelTrigger.current ?? trigger
          closePanel()
        }
      }
    }
    focusAfterRemoval.current = trigger
    setRemoval(null)
  }

  const flushNote = useCallback((n: number): void => {
    const text = takeNoteDraft(n)
    if (text !== undefined) submit({ kind: 'set-note', episode: n, text: text.trim() })
  }, [submit, takeNoteDraft])

  const scheduleNote = (n: number, text: string): void => {
    takeNoteDraft(n)
    pendingNotes.current.set(n, { text, timer: window.setTimeout(() => flushNote(n), 450) })
    setDraftNotes(prev => ({ ...prev, [n]: text }))
  }

  useEffect(() => {
    const pending = pendingNotes.current
    return () => {
      // 关闭弹窗或按 Escape 时，仍把最后一段尚未到 debounce 时间的文字送出。
      for (const n of pending.keys()) flushNote(n)
    }
  }, [flushNote])

  const title = t.titleCn || t.title
  const syncLabel = syncIssue?.uncertain ? '待确认' : '未保存'
  const saveState = (<span className="ge-save-state" role="status">{saving ? '正在保存…' : syncIssue ? (
                <button type="button" className="ge-save-issue" aria-label={`${syncLabel}，${syncIssue.reason}`}
                  onClick={() => toast(syncIssue.reason, { err: !syncIssue.uncertain })}>
                  {syncLabel}
                </button>
              ) : ''}</span>)
  const [expanded, setExpanded] = useState<number | null>(null)
  const writer = useRef<HTMLDialogElement>(null)
  const active = expanded !== null && marked.has(expanded) ? expanded : null
  useLayoutEffect(() => {
    if (active === null) {
      setExpanded(null)
      return
    }
    const dialog = writer.current!
    dialog.showModal()
    dialog.querySelector('textarea')?.focus()
    return () => dialog.close()
  }, [active])
  const noteField = (n: number, large = false) => (
    <textarea rows={2} className={`${large ? 'ge-writing' : 'ge-row-note'} custom-scrollbar`} data-episode={n}
      aria-label={`第 ${n} 集备注`} onFocus={e => { editing.current = e.currentTarget }} value={draftNotes[n] ?? ''}
      placeholder="这集哪里戳中你了…" maxLength={GOOD_EPISODE_NOTE_MAX_LENGTH}
      onChange={e => scheduleNote(n, e.target.value)} onBlur={() => { editing.current = null; flushNote(n) }} />
  )
  const finishWriting = () => {
    if (active !== null) flushNote(active)
    setExpanded(null)
  }
  const removalLabel = removal?.kind === 'single'
    ? (specialAt(layout, removal.position) ? episodeLabel(layout, removal.position) : `第 ${removal.position} 集`)
    : ''

  return (
    <div
      className="dlg-backdrop ge-backdrop open"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div role="dialog" aria-modal="true" aria-label="标记鉴赏神回" className="dlg ge-dlg">
        <span className="tape tl gold" />
        <button type="button" className="dlg-close" onClick={onClose} aria-label="关闭" title="关闭">
          <Ic name="x" cls="ic" />
        </button>

        <header className="ge-header">
          <div className="ge-heading">
            <h3 className="dlg-title ge-title">
              <Ic name="star" cls="ic ic-sm ge-star" />
              鉴赏神回
              {saveState}
            </h3>
            <p className="dlg-sub">
              『{title}』
              {view === 'all' && <span className="ge-hint">
                <span className="ge-hover-hint">点集号直接标记，悬停可先看标题再点亮</span>
                <span className="ge-touch-hint">点集号标记，点 <Ic name="doc" cls="ic ic-sm" /> 看章节</span>
              </span>}
            </p>
          </div>
          <div className="ge-view-toggle" ref={viewToggle}>
            <button type="button" className={`ge-view-btn${view === 'all' ? ' on' : ''}`}
              aria-pressed={view === 'all'} onClick={() => switchView('all')}>
              全部集数 <span className="ge-view-count">{maxN}</span>
            </button>
            <button type="button" className={`ge-view-btn${view === 'marked' ? ' on' : ''}`}
              aria-pressed={view === 'marked'} onClick={() => switchView('marked')}>
              <Ic name="star" cls="ic ic-sm" /> 只看鉴赏神回 <span className="ge-view-count">{episodes.length}</span>
            </button>
          </div>
        </header>

        <div className="ge-content">
          <div className="ge-body custom-scrollbar" ref={body}>
            {view === 'all' ? (
              <EpisodeGrid chapters={chapters} dismissTip={dismissTip} status={chapterStatus}
                marked={marked} notes={notes} onToggle={toggle} inspected={inspected?.position} panelId={panelId}
                onInspect={(position, trigger) => openPanel({ kind: 'chapter', position }, trigger)} />
            ) : episodes.length === 0 ? (
              <div className="ge-empty">
                <Ic name="star" cls="ic ge-empty-star" />
                <p>还没有标记的集数</p>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => switchView('all')}>
                  去点亮
                </button>
              </div>
            ) : (
              <div className="ge-list">
                {episodes.map((n) => (
                  <div key={n} className="ge-entry">
                    <div className="ge-row">
                    <button type="button" className="ge-row-ep"
                      onClick={e => setMark(n, false, e.currentTarget)} title="取消标记这一集">
                      <Ic name="star" cls="ic ic-sm" />
                      {specialAt(layout, n) ? episodeLabel(layout, n) : n}
                    </button>
                    {noteField(n)}
                    <button type="button" className="ge-action ge-expand" aria-label={`展开第 ${n} 集备注`}
                      onClick={() => setExpanded(n)}>展开</button>
                    </div>
                    <EpisodeTimes times={t.goodEpisodeTimes?.[n]} save={(from, to) => submit({ kind: 'time', episode: n, from, to })} />
                  </div>
                ))}
              </div>
            )}
          </div>
          {panel && (panel.kind !== 'chapter' || inspected) && (
            <section className="ge-panel custom-scrollbar" id={panelId} ref={panelNode} tabIndex={-1}
              aria-label={panel.kind === 'chapter' ? '章节资料' : panel.kind === 'range' ? '点亮区间' : '跳到集号'}>
              <button type="button" className="ge-panel-close" onClick={closePanel} aria-label="收起面板">
                <Ic name="x" cls="ic ic-sm" />
              </button>
              {panel.kind === 'chapter' ? inspected && <>
                <EpisodeChapterContent chapter={inspected} status={chapterStatus} note={notes[inspected.position]} />
                <EpisodeMarkAction marked={marked.has(inspected.position)}
                  onClick={e => { if (toggle(inspected.position, e.currentTarget)) closePanel() }} />
              </> : <>
                <h4 className="ge-panel-heading">{panel.kind === 'range' ? '点亮区间' : '跳到集号'}</h4>
                <EpisodeToolForm key={panel.kind} tool={panel} chapters={chapters} onJump={jump}
                  onRange={(start, end) => { submit({ kind: 'mark-range', start, end }); closePanel() }} />
              </>}
            </section>
          )}
        </div>
        <div className="ge-footer">
          <div className="ge-count">
            {episodes.length > 0 ? (
              <>
                <Ic name="star" cls="ic ic-sm" /> 已标 {episodes.length} 集
              </>
            ) : (
              <span className="faint">还没标</span>
            )}
          </div>
          <div className="ge-footer-actions">
            {view === 'all' && maxN >= 48 && <button type="button" className="ge-action"
              aria-expanded={panel?.kind === 'jump'} aria-controls={panel?.kind === 'jump' ? panelId : undefined}
              onClick={e => openPanel({ kind: 'jump' }, e.currentTarget)}>跳到</button>}
            {view === 'all' && maxN > 0 && <button type="button" className="ge-action ge-action-primary"
              aria-expanded={panel?.kind === 'range'} aria-controls={panel?.kind === 'range' ? panelId : undefined}
              onClick={e => openPanel({ kind: 'range', start: inspected?.label.replace(/^EP /, '') }, e.currentTarget)}>点亮区间</button>}
            <button type="button" className="btn btn-sm btn-ghost ge-clear-all" aria-haspopup="dialog"
              onClick={e => { dismissTip.current?.(); setRemoval({ kind: 'all', trigger: e.currentTarget }) }}
              disabled={episodes.length === 0}>
              全部撕掉
            </button>
          </div>
        </div>
        {active !== null && <dialog ref={writer} className="dlg ge-writer" aria-label="编辑神回备注"
          onKeyDown={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); finishWriting() }}>
          <span className="tape tl gold" />
          <h3 className="dlg-title ge-title"><Ic name="star" cls="ic ic-sm ge-star" />
            {specialAt(layout, active) ? episodeLabel(layout, active) : `第 ${active} 集`}备注{saveState}
          </h3>
          <p className="dlg-sub">『{title}』</p>
          {noteField(active, true)}
          <div className="ge-writing-actions">
            <span>{draftNotes[active]?.length ?? 0} / {GOOD_EPISODE_NOTE_MAX_LENGTH}</span>
            <button type="button" className="btn btn-sm btn-primary" onClick={finishWriting}>完成</button>
          </div>
        </dialog>}
        {removal && <ActionDialog
          title={removal.kind === 'all' ? '撕掉全部神回标记？' : `取消 ${removalLabel} 的点亮？`}
          message={removal.kind === 'all' ? `这部作品已标记的 ${episodes.length} 集及其备注和时间段会一起清空`
            : '这集的备注和时间段会一起删除，重新点亮也无法恢复'}
          confirmLabel={removal.kind === 'all' ? '确认撕掉' : '确认取消点亮'}
          onCancel={() => finishRemoval(false)} onConfirm={() => finishRemoval(true)} />}
      </div>
    </div>
  )
}
