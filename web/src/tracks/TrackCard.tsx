import { isArchiveId } from '../../shared/archive-id'
import { ask } from '../ConfirmAction'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SOURCES, type SourceBinding, type SourceId, type Track, type TrackPatch, type TrackStatus, type WatchMode } from '../api'
import { Popover } from '../Popover'
import { Ic, Spinner } from '../SketchIcon'
import { CatalogDownloadDialog } from '../CatalogDialog'
import { CatalogExternalWatch, EXTERNAL_WATCH_EDIT_LABEL } from '../CatalogExternalWatch'
import { toast } from '../Toast'
import { externalWatchHref, useExternalWatch } from '../externalWatch'
import { episodeLabel, specialAt, type EpisodeLayout } from '../../shared/episode-layout'
import { isCatalogAnimeId, isSharedAnimeId } from '../../shared/shared-anime'
import { SeasonStamp } from './SeasonStamp'
import { TagInput } from './TagInput'
import { SEG_CLS, SEG_ORDER, STAMP_CLS, STATUS_META, USER_TAG_MAX, allTagsOf, tagLimitToast, sourceEp, trackCoverImageProps, watchEp } from './common'
import {
  clampEpisode,
  episodeFromDrag,
  episodeProgressPercent,
  episodeProgressPercentWithAnchor,
  parseEpisodeDraft,
  type EpisodeProgressAnchor,
} from './progress'

// ── 卡片（手帐内页行卡） ───────────────────────────────────────────────────────
export function TrackCard({
  t, ranking,
  ownerId,
  tagChoices = [],
  isToday,
  bound,
  locating,
  onContinue,
  onPatch,
  onStatus,
  onEdit,
  onAskRemove,
  onMarkGood,
  onBackfill,
  onSharedDetails,
  canEditExternalWatch,
  onWriteReview,
  onMakePoster,
  posterBusy,
}: {
  t: Track
  ranking?: string
  ownerId: number | undefined
  tagChoices?: readonly string[]
  isToday: boolean
  bound: Partial<Record<SourceId, SourceBinding>>
  locating: boolean
  onContinue: (source: SourceId, mode: WatchMode, rebind?: boolean) => void
  onPatch: (bgmId: number, p: TrackPatch) => void
  onStatus: (s: TrackStatus) => void
  onEdit: () => void
  onAskRemove: () => void
  onMarkGood: () => void
  onBackfill: () => void
  onSharedDetails: () => void
  canEditExternalWatch: boolean
  onWriteReview: () => void
  onMakePoster?: () => void
  posterBusy?: boolean
}): JSX.Element {
  const title = t.titleCn || t.title
  const capped = t.totalEpisodes != null && t.episode >= t.totalEpisodes
  const ep = watchEp(t)
  const [addingTag, setAddingTag] = useState(false)
  const [episodePreview, setEpisodePreview] = useState<number | null>(null)
  const commitTag = (value: string): void => {
    const v = value.trim()
    if (v && !allTagsOf(t).includes(v)) {
      if (t.userTags.length >= USER_TAG_MAX) {
        tagLimitToast()
      } else {
        onPatch(t.bgmId, { userTags: [...t.userTags, v] })
        toast(`贴上了『${v}』标签`)
      }
    }
    setAddingTag(false)
  }

  const commitEpisode = (next: number): void => {
    if (!Number.isSafeInteger(next)) return
    const ep = clampEpisode(next, t.totalEpisodes)
    setEpisodePreview(null)
    if (ep === t.episode) return
    if (ep === 0 && t.episode > 1) {
      void ask('重置观看进度？', `《${title}》将从第 ${t.episode} 集退回到未观看`, '重置进度', false)
        .then(ok => { if (ok) onPatch(t.bgmId, { episode: 0 }) })
      return
    }
    const p: TrackPatch = { episode: ep }
    // 「想看」首次推进 → 自动转「在看」。反方向（推满 → 看完）**不**自动，见文件头注释。
    if (ep > 0 && t.status === 'plan') {
      p.status = 'watching'
      toast(`『${title}』开始追啦`)
    }
    onPatch(t.bgmId, p)
  }
  const step = (delta: number): void => commitEpisode(t.episode + delta)

  const considering = t.status === 'considering'
  const cover = trackCoverImageProps(t, ownerId)
  // 真实 BGM 条目的看完 / 在看才有「写点评」入口；手动条目先回填，避免点到需要正数 bgmId 的接口。
  const canReview = t.bgmId > 0 && (t.status === 'done' || t.status === 'watching')
  // 0–5：翻旧的档位。次数再多也只到 5，痕迹不会无限堆下去。
  const heat = considering ? Math.min(5, t.observeCount) : undefined

  return (
    <article className={`trk-row${considering ? ' is-considering' : ''}`} data-heat={heat}>
      <span className={`tape tr ${considering ? 'lav' : isToday ? 'sakura' : 'teal'}`} />
      {considering && <WearLayer />}
      <div className="trk-cover" onClick={onEdit} title="想改封面的话，戳我一下…" style={{ cursor: 'pointer', position: 'relative' }}>
        {cover.src ? (
          <img className="cover-img" alt={title} loading="lazy" decoding="async" {...cover} />
        ) : (
          <div className="cover-ph">☆</div>
        )}
        {considering && <span className="cover-seal">観望中</span>}
        {isToday && <span className="chip-today cover-today">今天更新</span>}
        <SeasonStamp ranking={ranking} airDate={t.airDate} className="cover-season" />
      </div>
      <div className="trk-body">
        <div className="trk-head">
          <div className="trk-marks">
            <span
              className={`stamp small ${STAMP_CLS[t.status]}`}
            >
              {STATUS_META.find((m) => m.key === t.status)?.label}
            </span>
            {isToday && <span className="chip-today">今天更新</span>}
            <SeasonStamp ranking={ranking} airDate={t.airDate} className="marks-season" />
            <FavHearts value={t.favorite} onChange={(n) => onPatch(t.bgmId, { favorite: n })} />
            <button
              type="button"
              className="trk-edit-mobile"
              onClick={onEdit}
              title="查看封面和标签"
              aria-label={`编辑『${title}』的封面和标签`}
            >
              <Ic name="edit" cls="ic ic-sm" />
              <span>详情</span>
            </button>
          </div>
          <div className="trk-title" title={title}>
            {title}
          </div>
          <span className="trk-ep">
            {considering
              ? '还没开动'
              : t.totalEpisodes === 0 ? '无正篇' : t.totalEpisodes != null ? `${episodePreview ?? t.episode} / ${t.totalEpisodes}` : `${episodePreview ?? t.episode} 集`}
          </span>
        </div>

        <div className="ep-ctrl">
          {/* 观望：不放集数、不放步进器、不放进度条 —— 那一套是「看到第几集」的语义 */}
          {t.status === 'considering' ? (
            <>
              <WatchMarks value={t.observeCount} onChange={(n) => onPatch(t.bgmId, { observeCount: Math.max(0, n) })} />
              <span className="wm-rule" />
            </>
          ) : t.totalEpisodes === 0 ? null : (
          <>
          <div className="stepper">
            <button
              type="button"
              className="ep-minus"
              aria-label="减一集"
              onClick={() => step(-1)}
              disabled={t.episode <= 0}
            >
              <Ic name="minus" cls="ic ic-sm" />
            </button>
            <EpisodeInput episode={episodePreview ?? t.episode} total={t.totalEpisodes} onCommit={commitEpisode} />
            <button
              type="button"
              className="ep-plus"
              aria-label="加一集"
              onClick={() => step(1)}
              disabled={capped}
            >
              <Ic name="plus" cls="ic ic-sm" />
            </button>
          </div>
          <EpisodeProgress
            episode={t.episode}
            total={t.totalEpisodes}
            done={t.status === 'done'}
            previewEpisode={episodePreview}
            onPreview={setEpisodePreview}
            onCommit={commitEpisode}
          />
          </>
          )}
        </div>

        {/* 标签：BGM 标签只读；自定义标签卡片上直接增删（原型稿形态） */}
        <div className="tagx-row">
          {t.bgmTags.map((x) => (
            <span key={`b-${x}`} className="tagx" title={isSharedAnimeId(t.bgmId) ? '公开标签' : '来自 Bangumi（不可编辑）'}>
              {x}
            </span>
          ))}
          {t.userTags.map((x) => (
            <span key={`u-${x}`} className="tagx mine" title={`自定义「${x}」（点击移除）`}>
              {x}
              <button
                type="button"
                aria-label={`删除标签 ${x}`}
                onClick={() => onPatch(t.bgmId, { userTags: t.userTags.filter((y) => y !== x) })}
              >
                <Ic name="x" cls="ic ic-sm" />
              </button>
            </span>
          ))}
          {addingTag ? (
            <TagInput choices={tagChoices} excluded={allTagsOf(t)} onCommit={commitTag} onCancel={() => setAddingTag(false)} />
          ) : (
            <button type="button" className="tagx tagx-add" onClick={() => setAddingTag(true)}>
              ＋ 标签
            </button>
          )}
        </div>

        <div className={`trk-actions${canReview ? ' has-review' : ''}`}>
          {isSharedAnimeId(t.bgmId) ? (
            <button type="button" className="btn btn-sm" onClick={onSharedDetails}>作品资料</button>
          ) : t.bgmId < 0 ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={onBackfill} title="从这条标题回填 BGM 条目">
              <Ic name="refresh" cls="ic ic-sm" />
              回填 BGM
            </button>
          ) : (
            <>
              <ContinueWatchAction
                bgmId={t.bgmId}
                label={considering ? '试看' : '继续看'}
                ep={ep}
                bound={bound}
                locating={locating}
                onPick={onContinue}
              />
              {!isArchiveId(t.bgmId) && <a
                className="btn btn-sm btn-ghost"
                href={`https://bgm.tv/subject/${t.bgmId}`}
                target="_blank"
                rel="noreferrer"
                title="在 Bangumi 查看详情"
              >
                <Ic name="external" cls="ic ic-sm" />
                BGM
              </a>}
            </>
          )}
          <button
            type="button"
            className={`btn btn-sm btn-ghost trk-sec${t.goodEpisodes.length > 0 ? ' ge-trigger-on' : ''}`}
            onClick={onMarkGood}
            title={t.goodEpisodes.length > 0 ? `已标 ${t.goodEpisodes.length} 集好看` : '标记鉴赏神回'}
          >
            <Ic name="star" cls="ic ic-sm" />
            {t.goodEpisodes.length > 0 ? t.goodEpisodes.length : '鉴赏神回'}
          </button>
          {canReview && (
            <button
              type="button"
              className="btn btn-sm btn-ghost trk-sec"
              onClick={onWriteReview}
              title={t.status === 'watching' ? '写点评（先说看到第几话）' : '写点评，或者推荐给别人'}
            >
              <Ic name="edit" cls="ic ic-sm" />
              点评
            </button>
          )}
          {onMakePoster && (
            <button
              type="button"
              className="btn btn-sm btn-ghost trk-sec"
              onClick={onMakePoster}
              disabled={posterBusy}
              title="把你的点评做成一张分享图"
            >
              <Ic name="star" cls="ic ic-sm" />
              {posterBusy ? '生成中…' : '分享图'}
            </button>
          )}
          <div className="trk-tail">
            <StatusSeg t={t} considering={considering} onStatus={onStatus} />
            <TrackMenu
              t={t}
              nudge={considering && t.observeCount >= NUDGE_AT}
              canReview={canReview}
              canEditExternalWatch={canEditExternalWatch}
              onStatus={onStatus}
              onMarkGood={onMarkGood}
              onWriteReview={onWriteReview}
              onMakePoster={onMakePoster}
              posterBusy={posterBusy}
              onAskRemove={onAskRemove}
            />
          </div>
        </div>
      </div>
    </article>
  )
}

function menuItems(menu: HTMLDivElement): HTMLButtonElement[] {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')).filter(el => el.getClientRects().length > 0)
}

function focusMenu(menu: HTMLDivElement | null): void {
  if (menu) menuItems(menu)[0]?.focus({ preventScroll: true })
}

function TrackMenu({
  t,
  nudge,
  canReview,
  canEditExternalWatch,
  onStatus,
  onMarkGood,
  onWriteReview,
  onMakePoster,
  posterBusy,
  onAskRemove,
}: {
  t: Track
  nudge: boolean
  canReview: boolean
  canEditExternalWatch: boolean
  onStatus: (s: TrackStatus) => void
  onMarkGood: () => void
  onWriteReview: () => void
  onMakePoster?: () => void
  posterBusy?: boolean
  onAskRemove: () => void
}): JSX.Element {
  const [panel, setPanel] = useState<'menu' | 'download' | 'external-watch' | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const open = panel === 'menu'
  const closePanel = (): void => {
    trigger.current?.focus({ preventScroll: true })
    setPanel(null)
  }
  const run = (fn: () => void) => (): void => {
    closePanel()
    fn()
  }
  return (
    <div className={`trk-menu${open ? ' open' : ''}`}>
      <button
        ref={trigger}
        type="button"
        className="btn btn-sm btn-ghost trk-menu-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="更多操作"
        title="更多"
        onClick={() => setPanel(open ? null : 'menu')}
      >
        <Ic name="dots" cls="ic ic-sm" />
        {nudge && !open && <Nudge />}
      </button>
      <Popover anchor={trigger} open={open} onClose={() => setPanel(null)} align="end" maxHeight={420} className="trk-menu-pop">
        <div ref={focusMenu} className="trk-menu-items" role="menu" aria-label="更多操作" onKeyDown={e => {
          if (e.key === 'Escape' || e.key === 'Tab') {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation() }
            closePanel()
            return
          }
          if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
          e.preventDefault()
          const items = menuItems(e.currentTarget)
          const index = items.findIndex(el => el === document.activeElement)
          let next = (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
          if (e.key === 'Home') next = 0
          if (e.key === 'End') next = items.length - 1
          items[next]?.focus()
        }}>
          {SEG_ORDER.map((s) => (
            <button
              key={s}
              type="button"
              role="menuitemradio"
              aria-checked={t.status === s}
              className={`trk-menu-item trk-menu-shortcut${t.status === s ? ' on' : ''}`}
              data-status={SEG_CLS[s]}
              onClick={run(() => onStatus(s))}
            >
              {STATUS_META.find((m) => m.key === s)?.label}
            </button>
          ))}
          <div className="trk-menu-sep" />
          {!t.downloadBlocked && isCatalogAnimeId(t.bgmId) && <button type="button" role="menuitem" className="trk-menu-item" aria-haspopup="dialog" onClick={() => setPanel('download')}>下载</button>}
          {canEditExternalWatch && t.bgmId > 0 && <button type="button" role="menuitem" className="trk-menu-item" aria-haspopup="dialog" onClick={() => setPanel('external-watch')}>{EXTERNAL_WATCH_EDIT_LABEL}</button>}
          <button type="button" role="menuitem" className="trk-menu-item trk-menu-shortcut" onClick={run(onMarkGood)}>
            {t.goodEpisodes.length > 0 ? `鉴赏神回（${t.goodEpisodes.length}）` : '鉴赏神回'}
          </button>
          {canReview && (
            <button type="button" role="menuitem" className="trk-menu-item trk-menu-shortcut" onClick={run(onWriteReview)}>
              写点评
            </button>
          )}
          {onMakePoster && (
            <button type="button" role="menuitem" className="trk-menu-item trk-menu-shortcut" disabled={posterBusy} onClick={run(onMakePoster)}>
              {posterBusy ? '分享图生成中…' : '做分享图'}
            </button>
          )}
          <div className="trk-menu-sep" />
          <button type="button" role="menuitem" className="trk-menu-item danger" onClick={run(onAskRemove)}>
            移出追番
          </button>
        </div>
      </Popover>
      {/* 菜单项随浮层卸载，关闭弹窗时把焦点交回卡片上的「更多」 */}
      {panel === 'download' && !t.downloadBlocked && isCatalogAnimeId(t.bgmId) && trigger.current &&
        <CatalogDownloadDialog id={t.bgmId} title={t.titleCn || t.title} trigger={trigger.current} onClose={() => setPanel(null)} />}
      {panel === 'external-watch' && canEditExternalWatch && t.bgmId > 0 &&
        <CatalogExternalWatch bgmId={t.bgmId} title={t.titleCn || t.title} onClose={closePanel} />}
    </div>
  )
}

function StatusSeg({
  t,
  considering,
  onStatus,
}: {
  t: Track
  considering: boolean
  onStatus: (s: TrackStatus) => void
}): JSX.Element {
  return (
    <div className="status-seg trk-sec" role="group" aria-label="追番状态">
      {SEG_ORDER.map((s) => (
        <button
          key={s}
          type="button"
          className={`seg-btn${t.status === s ? ' on' : ''}`}
          data-status={SEG_CLS[s]}
          aria-pressed={t.status === s}
          onClick={() => onStatus(s)}
        >
          {s === 'watching' && considering && t.observeCount >= NUDGE_AT && <Nudge />}
          {STATUS_META.find((m) => m.key === s)?.label}
        </button>
      ))}
    </div>
  )
}

function EpisodeInput({
  episode,
  total,
  onCommit,
}: {
  episode: number
  total: number | null
  onCommit: (episode: number) => void
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const focusPending = useRef(false)
  // 常见集数统一预留四位，避免同列卡片的加号和进度条随位数左右错位。
  const episodeWidth = `calc(${Math.max(4, String(episode).length, String(total ?? 0).length)}ch + 2.5em)`

  useEffect(() => {
    if (draft !== null && focusPending.current) {
      focusPending.current = false
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [draft])

  const commit = (): void => {
    if (draft === null) return
    focusPending.current = false
    setDraft(null)
    const next = parseEpisodeDraft(draft, total)
    if (next != null) onCommit(next)
  }

  if (draft !== null) {
    return (
      <input
        ref={inputRef}
        className="ep-num ep-num-input"
        style={{ width: episodeWidth }}
        value={draft}
        inputMode="numeric"
        pattern="[0-9]*"
        aria-label="直接输入看到的集数"
        onChange={(event) => setDraft(event.currentTarget.value.replace(/[^0-9]/g, ''))}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            focusPending.current = false
            setDraft(null)
          }
        }}
      />
    )
  }

  return (
    <button
      type="button"
      className="ep-num ep-num-button"
      style={{ width: episodeWidth }}
      onClick={() => {
        focusPending.current = true
        setDraft(String(episode))
      }}
      title="点这里直接输入集数"
      aria-label={`当前第 ${episode} 集，点击直接输入`}
    >
      EP {episode}
    </button>
  )
}

const EPISODE_DRAG_THRESHOLD_PX = 4

function EpisodeProgress({
  episode,
  total,
  done,
  previewEpisode,
  onPreview,
  onCommit,
}: {
  episode: number
  total: number | null
  done: boolean
  previewEpisode: number | null
  onPreview: (episode: number | null) => void
  onCommit: (episode: number) => void
}): JSX.Element {
  const progressRef = useRef<HTMLDivElement>(null)
  const previousRef = useRef<{ episode: number; total: number | null }>({ episode, total })
  const [progressAnchor, setProgressAnchor] = useState<EpisodeProgressAnchor | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startEpisode: number
    width: number
    moved: boolean
    target: Element
  } | null>(null)
  const [dragEpisode, setDragEpisode] = useState<number | null>(null)
  const max = total != null && total > 0 ? total : null
  const current = max != null ? Math.min(max, Math.max(0, episode)) : Math.max(0, episode)
  const shown = dragEpisode ?? previewEpisode ?? current
  const percentage = episodeProgressPercentWithAnchor(shown, max, progressAnchor)

  useLayoutEffect(() => {
    const previous = previousRef.current
    if (total == null || (previous.total != null && previous.total !== total)) {
      setProgressAnchor(null)
    } else if (previous.total == null && total > 0) {
      setProgressAnchor({
        episode: Math.max(0, Math.floor(previous.episode)),
        percentage: episodeProgressPercent(previous.episode, null),
      })
    }
    if (progressAnchor && total != null && total > 0 && episode >= total) setProgressAnchor(null)
    previousRef.current = { episode, total }
  }, [episode, total, progressAnchor])
  const valueFromDrag = (clientX: number): number | null => {
    const drag = dragRef.current
    if (!drag || max == null) return null
    return episodeFromDrag(clientX, drag.startX, drag.startEpisode, drag.width, max)
  }

  const release = (): void => {
    const drag = dragRef.current
    if (!drag) return
    if (drag.target instanceof HTMLElement && drag.target.hasPointerCapture(drag.pointerId)) {
      drag.target.releasePointerCapture(drag.pointerId)
    }
  }

  const startDrag = (event: React.PointerEvent<HTMLElement>): void => {
    // 触屏容易在滑动别的内容时误触进度条；鼠标（含缩窄到移动端宽度的 PC 网页）不受影响，
    // 触屏用户改用上面「点击直接输入集数」。pointerType 是实际输入设备，不看视口宽度。
    if (event.pointerType === 'touch') return
    if (max == null) return
    const rect = progressRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    const startEpisode = current
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startEpisode,
      width: rect.width,
      moved: false,
      target: event.currentTarget,
    }
    setDragEpisode(startEpisode)
    onPreview(startEpisode)
  }

  const startBarDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    startDrag(event)
  }

  const startHandleDrag = (event: React.PointerEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    startDrag(event)
  }

  const moveDrag = (event: React.PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!drag.moved && Math.abs(event.clientX - drag.startX) < EPISODE_DRAG_THRESHOLD_PX) return
    drag.moved = true
    const next = valueFromDrag(event.clientX)
    if (next == null) return
    setDragEpisode(next)
    onPreview(next)
  }

  const finishDrag = (event: React.PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const next = drag.moved ? valueFromDrag(event.clientX) : drag.startEpisode
    release()
    dragRef.current = null
    setDragEpisode(null)
    onPreview(null)
    if (drag.moved && next != null && next !== drag.startEpisode) onCommit(next)
  }

  const cancelDrag = (event: React.PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    release()
    dragRef.current = null
    setDragEpisode(null)
    onPreview(null)
  }

  const nudge = (delta: number): void => {
    if (max == null) return
    const next = Math.min(max, Math.max(0, current + delta))
    if (next !== current) onCommit(next)
  }

  return (
    <div
      ref={progressRef}
      className={`ep-progress-shell${max == null ? ' is-static' : ''}${dragEpisode !== null ? ' is-dragging' : ''}`}
      role={max != null ? 'slider' : 'progressbar'}
      tabIndex={max != null ? 0 : undefined}
      aria-label={max != null ? '拖动调整观看进度' : '观看进度，连载中'}
      aria-orientation={max != null ? 'horizontal' : undefined}
      aria-valuemin={0}
      aria-valuemax={max ?? 100}
      aria-valuenow={max != null ? shown : percentage}
      aria-valuetext={max != null ? `第 ${shown} 集，共 ${max} 集` : `第 ${current} 集，连载中`}
      onPointerDown={startBarDrag}
      onPointerMove={moveDrag}
      onPointerUp={finishDrag}
      onPointerCancel={cancelDrag}
      onKeyDown={(event) => {
        if (max == null) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
          event.preventDefault()
          nudge(-1)
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
          event.preventDefault()
          nudge(1)
        } else if (event.key === 'Home') {
          event.preventDefault()
          if (current !== 0) onCommit(0)
        } else if (event.key === 'End') {
          event.preventDefault()
          if (current !== max) onCommit(max)
        }
      }}
    >
      {/* 轨道单独裁切填充，滑块留在外层，才能跨在细条两侧正常拖动。 */}
      <div className={`prog ep-progress-track${done ? ' done' : ''}`}>
        <i style={{ width: `${percentage}%` }} />
      </div>
      {max != null && (
        <button
          type="button"
          className="ep-progress-handle"
          style={{ left: `clamp(9px, ${percentage}%, calc(100% - 9px))` }}
          aria-label="按住拖动调整观看进度"
          onPointerDown={startHandleDrag}
          onClick={(event) => event.preventDefault()}
        >
          <span className="ep-progress-grip" aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

// ── 最爱程度（纱雾贴纸）───────────────────────────────────────────────────────

/**
 * 最爱程度：6 颗爱心贴纸，纱雾口吻。点亮到第 N 颗＝喜欢程度 N；再点同一颗＝清零，
 * 省得单独放个「清除」按钮（跟桌面端 FavoriteStars 同一套交互）。
 */
const FAV_LINES = [
  '……才没有很喜欢啦',
  '唔……稍微、有一点点在意而已',
  '……还、还可以吧',
  '算是……蛮喜欢的了',
  '真的很喜欢呢……不要笑我',
  '全部点亮了……笨蛋，是最喜欢的意思啦！！',
]
function FavHearts({ value, onChange }: { value: number; onChange: (n: number) => void }): JSX.Element {
  const pick = (n: number): void => {
    const next = value === n ? 0 : n
    onChange(next)
    // 点击才是真触发（手机没有 hover），所以气泡话靠 toast 念出来，不靠 title
    toast(next > 0 ? `纱雾：${FAV_LINES[next - 1]}` : '纱雾把爱心擦掉了……')
  }
  return (
    <div className="fav-hearts" title={value > 0 ? `喜欢程度 ${value}/6（点同一颗清空）` : '点颗心，把喜欢程度告诉纱雾嘛…'}>
      {Array.from({ length: 6 }, (_, i) => {
        const n = i + 1
        const filled = n <= value
        return (
          <button
            key={n}
            type="button"
            className={`fav-heart${filled ? ' on' : ''}`}
            onClick={() => pick(n)}
            aria-label={`设为喜欢程度 ${n}`}
          >
            <Ic name="heart" cls="ic ic-sm" />
          </button>
        )
      })}
    </div>
  )
}

/**
 * 「瞄了一眼」印记条 —— 观望态下替掉集数步进器和进度条那一整行。
 *
 * 观望的番压根没在看，「看到第几集」的那套控件在这儿全是空转。点第 N 枚眼睛章直接记成
 * N 次，点当前最后一枚退回 N−1；盖满 5 枚之后章不再增加，靠末尾的 ＋ 继续累计，总数写成
 * 右上角那个手写小字。总数**绝对定位**：插进流里会在盖第 6 章的瞬间把 ＋ 往右顶，
 * 按钮从指尖底下跑掉。次数不设上限（跟评分类字段有意区分：一个是行为统计，一个是评分）。
 */
const WM_SLOTS = 5
function WatchMarks({ value, onChange }: { value: number; onChange: (n: number) => void }): JSX.Element {
  return (
    <div className="watchmarks" title={`观望 ${value} 次`}>
      <span className="wm-cap">瞄了</span>
      {Array.from({ length: WM_SLOTS }, (_, i) => i + 1).map((n) => (
        <button
          key={n}
          type="button"
          className={`wm-eye${n <= value ? ' on' : ''}`}
          aria-label={`记成观望 ${n} 次`}
          // 点当前最后一枚 = 撤回一次，省掉一个专门的「−」按钮
          onClick={() => onChange(value === n ? n - 1 : n)}
        >
          <Ic name="eye" cls="ic ic-sm" />
        </button>
      ))}
      <button type="button" className="wm-add" aria-label="再瞄一眼" onClick={() => onChange(value + 1)}>
        <Ic name="plus" cls="ic ic-sm" />
      </button>
      {value > WM_SLOTS && <span className="wm-more">{value}</span>}
    </div>
  )
}

/**
 * 翻旧痕迹层 —— 观望次数越多，这一页被翻回来看过的证据越多（铅笔线 / 补的胶带 /
 * 圈一圈 / 茶渍 / 折角）。哪一档显示哪几样全在 CSS 的 `[data-heat]` 里，这里只负责
 * 把这些痕迹摆进 DOM。整层 `pointer-events:none` 且绝对定位，翻得再旧也不动布局。
 * 铅笔波浪线和圈是 CSS 伪元素，长在标题和印记条自己身上，不在这儿。
 */
function WearLayer(): JSX.Element {
  return (
    <div className="wear" aria-hidden="true">
      <span className="w-stain s1" />
      <span className="w-stain s2" />
      <span className="w-tape" />
      <span className="w-dogear" />
    </div>
  )
}

/** 观望次数够多时，纱雾从「在追」上方探头催一句。沿用页尾立绘那套「头像 + 手写气泡」。 */
const NUDGE_AT = 4
function Nudge(): JSX.Element {
  return (
    <span className="nudge" aria-hidden="true">
      <img className="nudge-face" src="/assets/sagiri-nudge.webp" alt="" />
      <span className="bubble">追吧！</span>
    </span>
  )
}

// 卡片的旋转会让 fixed 遮罩以卡片为包含块；弹窗挂到 body，避免被压窄或裁切。
export function WatchSourceDialog({ ep, layout, bound, title, onClose, onPick }: {
  ep: number
  layout?: EpisodeLayout
  bound: Partial<Record<SourceId, SourceBinding>>
  title?: string
  onClose: () => void
  onPick: (source: SourceId, mode: WatchMode, rebind?: boolean) => void
}): JSX.Element {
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
            <h3 className="dlg-title">{title && `${title} · `}要看{specialAt(layout, ep) ? episodeLabel(layout, ep) : `第 ${ep} 话`}啦</h3>
            <p className="dlg-sub">
              从哪儿看呀……笨、笨蛋，才不是催你。挑个源，再挑「在纱雾这儿看」还是「跳去源站」。
            </p>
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

export function ContinueWatchAction({ bgmId, label, ep, layout, bound, locating, onOpen, onPick, className = 'btn btn-sm btn-primary' }: {
  bgmId?: number
  className?: string
  label: string
  ep: number
  layout?: EpisodeLayout
  bound: Partial<Record<SourceId, SourceBinding>>
  locating: boolean
  onOpen?: () => void
  onPick: (source: SourceId, mode: WatchMode, rebind?: boolean) => void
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
    {open && <WatchSourceDialog ep={ep} layout={layout} bound={bound} onClose={() => setOpen(false)} onPick={onPick} />}
  </>
}
