import { CoverImage } from './CoverImage'
import { CatalogCover } from './CatalogCover'
import { lazy, Suspense, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'
import type { CalendarItem, CalendarResult, SourceBinding, SourceId, Track, WatchMode } from './api'
import { CALENDAR_TTL, SOURCES, coverImageProps, fetchCalendar, sourceById } from './api'
import { useAuth } from './auth'
const ExternalWatchEditButton = lazy(async () => ({ default: (await import('./CatalogExternalWatch')).ExternalWatchEditButton }))
import { openFindAnime, requestAnimeWatch } from './findAnimeEvents'
import { ContinueWatchAction } from './tracks/WatchActions'
import { watchEp } from './tracks/common'
import { useSourceWatch } from './tracks/useSourceWatch'
import { useTrackToggle } from './useTrackToggle'
import { navigate } from './router'
import { cachePeek } from './dataCache'
import { Ic, Spinner } from './SketchIcon'
import { CatalogDownloadButton } from './CatalogDialog'
import { calendarWeek, arrangeWeek, type Airing } from './calendarWeek'
import { useIsWide } from './useMediaQuery'
import { SketchSheet } from './SketchSheet'
import { LegacyCalendarRig, useSpriteStyle } from './sprites'

// 与服务端使用相同有效期；本地命中还须检查原始更新时间，避免两层缓存叠加
type CalendarLayout = 'horizontal' | 'vertical'

const CALENDAR_LAYOUT_KEY = 'calendar-layout'

function readCalendarLayout(): CalendarLayout {
  if (typeof window === 'undefined') return 'horizontal'
  try {
    const value = window.localStorage.getItem(CALENDAR_LAYOUT_KEY)
    return value === 'vertical' ? 'vertical' : 'horizontal'
  } catch {
    return 'horizontal'
  }
}

// 搜索比对忽略大小写、空格和常见标点，「Re:从零」「re 从零」都能命中
const normalizeTitle = (s: string): string => s.toLowerCase().replace(/[\s·・:：!！?？,，.。'"「」『』《》\-_~～]/g, '')

// Windows 上原生 overflow-x 容器左键拖拽不滚动（会变成文本/元素选区），右键拖拽又因为
// scroll-snap 冲过头 —— 这里用 pointer 事件接管左键拖拽，直接改 scrollLeft，两侧都跟手，
// 松手后按最近几帧的速度做惯性滑行（配合 CSS 关掉 scroll-snap），才是触控板/触屏那种
// "跟手 + 滑一段再停" 的手感，而不是原来那种松手就一整张地对齐跳过去。
// 卡片标题（.poster-title）要能正常拖蓝选字，所以按下时若落在它上面就整个放弃接管，
// 交还给浏览器原生的文字选区。
const NO_DRAG_SELECTOR = '.poster-title'
const FRICTION = 0.95
const MIN_VELOCITY = 0.05

function useDragScroll<T extends HTMLElement>(ref: React.RefObject<T>): {
  onPointerDown: (e: React.PointerEvent<T>) => void
  onPointerMove: (e: React.PointerEvent<T>) => void
  onPointerUp: (e: React.PointerEvent<T>) => void
  onClickCapture: (e: React.MouseEvent<T>) => void
} {
  const drag = useRef<{
    startX: number
    startScroll: number
    moved: boolean
    lastX: number
    lastT: number
    velocity: number
  } | null>(null)
  const suppressClick = useRef(false)
  const momentumFrame = useRef<number | null>(null)

  const stopMomentum = (): void => {
    if (momentumFrame.current !== null) {
      cancelAnimationFrame(momentumFrame.current)
      momentumFrame.current = null
    }
  }

  const runMomentum = (velocity: number): void => {
    const el = ref.current
    if (!el) return
    let v = velocity
    const step = (): void => {
      if (!el || Math.abs(v) < MIN_VELOCITY) {
        momentumFrame.current = null
        return
      }
      el.scrollLeft -= v * 16
      v *= FRICTION
      momentumFrame.current = requestAnimationFrame(step)
    }
    momentumFrame.current = requestAnimationFrame(step)
  }

  const onPointerDown = (e: React.PointerEvent<T>): void => {
    if (e.button !== 0 || !ref.current?.contains(e.target as Node)) return
    if ((e.target as HTMLElement).closest?.(NO_DRAG_SELECTOR)) return
    stopMomentum()
    const now = performance.now()
    drag.current = {
      startX: e.clientX,
      startScroll: ref.current.scrollLeft,
      moved: false,
      lastX: e.clientX,
      lastT: now,
      velocity: 0,
    }
  }

  const onPointerMove = (e: React.PointerEvent<T>): void => {
    const d = drag.current
    const el = ref.current
    if (!d || !el) return
    const dx = e.clientX - d.startX
    if (!d.moved && Math.abs(dx) < 4) return
    if (!d.moved) {
      d.moved = true
      el.setPointerCapture(e.pointerId)
    }
    e.preventDefault()
    el.scrollLeft = d.startScroll - dx

    const now = performance.now()
    const dt = now - d.lastT
    if (dt > 0) {
      // 瞬时速度，指数平滑一下避免抖动被最后一帧的噪声带偏
      const instant = (e.clientX - d.lastX) / dt
      d.velocity = d.velocity * 0.7 + instant * 0.3
    }
    d.lastX = e.clientX
    d.lastT = now
  }

  const onPointerUp = (e: React.PointerEvent<T>): void => {
    const d = drag.current
    if (d?.moved) {
      suppressClick.current = true
      if (ref.current?.hasPointerCapture(e.pointerId)) {
        ref.current.releasePointerCapture(e.pointerId)
      }
      if (Math.abs(d.velocity) > MIN_VELOCITY) runMomentum(d.velocity)
    }
    drag.current = null
  }

  // 拖拽结束时松手落在按钮（日期章）上会顺带触发一次 click —— 拖过了就吞掉这次点击。
  const onClickCapture = (e: React.MouseEvent<T>): void => {
    if (suppressClick.current) {
      suppressClick.current = false
      e.preventDefault()
      e.stopPropagation()
    }
  }

  return { onPointerDown, onPointerMove, onPointerUp, onClickCapture }
}

// 胶片翻页器的滚动状态：能否往左 / 往右翻、右边还有几部没露出。
// 只在内容溢出（scrollWidth > clientWidth）时才算「还有」，否则两侧箭头都隐藏。
// 翻页按「一屏宽度」推进，一次一屏，跟拖拽后停在整张卡的既定手感不冲突。
// 到边后就收起对应按钮，省得出现一个点了没反应的箭头。
function useFilmPager(el: React.RefObject<HTMLDivElement>, itemCount: number): {
  canPrev: boolean
  canNext: boolean
  remainingNext: number
  goPrev: () => void
  goNext: () => void
} {
  const [canPrev, setCanPrev] = useState(false)
  const [canNext, setCanNext] = useState(false)
  const [remainingNext, setRemainingNext] = useState(0)

  const update = (): void => {
    const c = el.current
    if (!c) return
    const max = c.scrollWidth - c.clientWidth
    setCanPrev(c.scrollLeft > 4)
    setCanNext(c.scrollLeft < max - 4)
    // 数一下还有几张卡片完全露不出来：取 .poster 子元素，右缘超出可视右缘的都算「还在外面」。
    const cards = Array.from(c.querySelectorAll<HTMLElement>('.poster'))
    const right = c.scrollLeft + c.clientWidth
    let outside = 0
    for (const card of cards) {
      if (card.offsetLeft + card.offsetWidth > right + 4) outside++
    }
    setRemainingNext(outside)
  }

  useEffect(() => {
    const c = el.current
    if (!c) return
    update()
    c.addEventListener('scroll', update, { passive: true })
    // 刷新后 itemCount 会让 effect 重跑；断点切换改 --film-cols 时则由观察器校准宽度。
    const ro = new ResizeObserver(() => update())
    ro.observe(c)
    return () => {
      c.removeEventListener('scroll', update)
      ro.disconnect()
    }
  }, [el, itemCount])

  const go = (dir: 1 | -1): void => {
    const c = el.current
    if (!c) return
    const max = Math.max(c.scrollWidth - c.clientWidth, 0)
    const target =
      dir === 1
        ? c.scrollLeft >= max - 4
          ? max
          : c.scrollLeft + c.clientWidth
        : c.scrollLeft <= 4
          ? 0
          : c.scrollLeft - c.clientWidth
    c.scrollTo({ left: target, behavior: 'smooth' })
  }

  return { canPrev, canNext, remainingNext, goPrev: () => go(-1), goNext: () => go(1) }
}


const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']

// 速写本：往下翻这一周 = 看纱雾把页头那张线稿画完。
// 进度 = 从周历顶部滚到「今天」那一栏的比例；只增不减——画好的颜色不会因为往回翻就褪掉。
// 页头画稿滚出视野后，缩成一张拍立得停到右下角（纱雾按钮上方）继续上色，滚回顶部再飞回去。
function useSketchbook(todayId: number, ready: boolean) {
  const heroRef = useRef<HTMLElement>(null)
  const dockRef = useRef<HTMLElement>(null)
  const [paint, setPaint] = useState(0)
  const [docked, setDocked] = useState(false)
  const [shown, setShown] = useState(false)
  const [dayLabel, setDayLabel] = useState('')

  useEffect(() => {
    if (!ready) return
    let frame = 0
    const measure = (): void => {
      frame = 0
      const content = document.querySelector('.calendar-content')
      const today = document.getElementById(`day-sec-${todayId}`)
      if (!content || !today) return
      const line = window.innerHeight * 0.4
      const start = content.getBoundingClientRect().top + window.scrollY - line
      const end = today.getBoundingClientRect().top + window.scrollY - line
      const p = end <= start ? 1 : Math.min(1, Math.max(0, (window.scrollY - start) / (end - start)))
      setPaint((prev) => Math.max(prev, p))
      let label = ''
      for (const sec of document.querySelectorAll<HTMLElement>('.day-sec')) {
        if (sec.getBoundingClientRect().top < line) label = WEEKDAY_NAMES[Number(sec.id.replace('day-sec-', ''))] ?? label
      }
      setDayLabel(label)
    }
    const onScroll = (): void => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [todayId, ready])

  useEffect(() => {
    const hero = heroRef.current
    if (!hero) return
    const io = new IntersectionObserver(([e]) => setDocked(!e.isIntersecting && e.boundingClientRect.bottom < 0))
    io.observe(hero)
    return () => io.disconnect()
  }, [])

  // 飞行：FLIP——从页头画稿当前的位置（此刻已在视口上方）飞到角落，反之亦然
  useEffect(() => {
    const hero = heroRef.current
    const dock = dockRef.current
    if (docked) setShown(true)
    const a = hero?.getBoundingClientRect()
    const b = dock?.getBoundingClientRect()
    if (!dock || !a?.width || !b?.width || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      if (!docked) setShown(false)
      return
    }
    const from = `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}) rotate(2.5deg)`
    const rest = 'translate(0, 0) scale(1) rotate(-4deg)'
    const anim = dock.animate(
      docked
        ? [{ transform: from, opacity: 0.4 }, { transform: rest, opacity: 1 }]
        : [{ transform: rest, opacity: 1 }, { transform: from, opacity: 0 }],
      { duration: docked ? 560 : 380, easing: docked ? 'cubic-bezier(.34, 1.3, .64, 1)' : 'cubic-bezier(.4, 0, 1, 1)', fill: 'both' },
    )
    // 飞回页头的途中仍要看得见，落地后才隐藏
    if (!docked) anim.onfinish = () => setShown(false)
    return () => anim.cancel()
  }, [docked])

  return { heroRef, dockRef, paint, docked, shown, dayLabel }
}

export function CalendarPage({ onBackToTop }: { onBackToTop: () => void }): JSX.Element {
  const [result, setResult] = useState(() => cachePeek<CalendarResult>('calendar'))
  const current = useRef(result)
  const manual = useRef(false)
  const generation = useRef(0)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [{ today: todayId, start }, setWeek] = useState(() => calendarWeek(new Date().getTime()))
  const [selectedDay, setSelectedDay] = useState(todayId)
  useEffect(() => {
    const now = new Date().getTime()
    const next = 86_400_000 - (now + 8 * 3_600_000) % 86_400_000
    const update = () => {
      const week = calendarWeek(new Date().getTime())
      if (week.today !== todayId || week.start !== start) {
        setWeek(week)
        setSelectedDay(week.today)
      }
    }
    const timer = window.setTimeout(update, next + 100)
    document.addEventListener('visibilitychange', update)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [todayId, start])
  const track = useTrackToggle()
  const sourceWatch = useSourceWatch(setError)
  const posterWatch: PosterWatch = {
    tracksById: track.tracksById,
    bindings: sourceWatch.bindings,
    locating: sourceWatch.locating,
    onContinue: (t, source, mode, rebind) => sourceWatch.continueWatch(sourceById(source), t, mode, rebind),
  }
  const [desktopLayout, setDesktopLayout] = useState<CalendarLayout>(readCalendarLayout)
  const wide = useIsWide()
  const layoutMode = wide ? desktopLayout : 'vertical'
  const legacySprite = useSpriteStyle() === 'old'
  const book = useSketchbook(todayId, !!result)

  const [onlyMine, setOnlyMine] = useState(() => {
    try {
      return window.localStorage.getItem('calendar-only-mine') === '1'
    } catch {
      return false
    }
  })
  useEffect(() => {
    try {
      window.localStorage.setItem('calendar-only-mine', onlyMine ? '1' : '0')
    } catch {
      // 存储不可用时不影响本次切换。
    }
  }, [onlyMine])

  useEffect(() => {
    try {
      window.localStorage.setItem(CALENDAR_LAYOUT_KEY, desktopLayout)
    } catch {
      // 存储不可用时不影响本次切换。
    }
  }, [desktopLayout])
  const load = (mode: 'open' | 'snapshot' | 'force'): void => {
    if (manual.current || (mode === 'snapshot' && !current.current)) return
    const id = ++generation.current
    manual.current = mode === 'force'
    setRefreshing(manual.current)
    setError(null)
    fetchCalendar(mode, current.current)
      .then(next => {
        if (generation.current !== id) return
        current.current = next
        setResult(next)
      })
      .catch((e: Error) => {
        if (generation.current === id) setError(e.message)
      })
      .finally(() => {
        if (generation.current !== id) return
        manual.current = false
        setLoading(false)
        setRefreshing(false)
      })
  }

  useEffect(() => {
    load('open')
    const resume = () => {
      if (document.visibilityState === 'visible') load('snapshot')
    }
    document.addEventListener('visibilitychange', resume)
    return () => {
      generation.current++
      document.removeEventListener('visibilitychange', resume)
    }
  }, [])

  const [query, setQuery] = useState('')
  const mineOnly = onlyMine && track.canTrack
  const needle = normalizeTitle(query)
  const searching = needle.length > 0
  const waiting = mineOnly && !track.ready
  const ordered = useMemo(() => result && arrangeWeek(result.data, start), [result, start])
  const days = useMemo(
    () =>
      ordered?.map((d) => ({
        ...d,
        items: d.items.filter(
          (i) =>
            (!mineOnly || track.tracked.has(i.id)) &&
            (!needle || normalizeTitle(i.name_cn).includes(needle) || normalizeTitle(i.name).includes(needle)),
        ),
      })),
    [ordered, mineOnly, track.tracked, needle],
  )
  const visible = (days ?? []).filter(day => !searching || day.items.length)
  visible.sort(
    (a, b) => (a.id - todayId + 7) % 7 - (b.id - todayId + 7) % 7,
  )
  const active = visible.find(day => day.id === selectedDay) ?? visible[0]
  const nav = useRef<HTMLElement>(null)
  const anchor = useRef<{ id: number; top: number } | null>(null)
  const section = (id: number) => document.getElementById('day-sec-' + id)
  const changeScope = (mine: boolean, id = active?.id) => {
    const heading = id && section(id)
    if (id && heading) anchor.current = { id, top: heading.getBoundingClientRect().top }
    setOnlyMine(mine)
  }
  useLayoutEffect(() => {
    if (waiting || !anchor.current) return
    const { id, top } = anchor.current
    anchor.current = null
    const target = section(id)
    if (!target) return
    // 长分区缩成空态后，原滚动深度可能已经落在下一天
    const limit = (nav.current?.getBoundingClientRect().bottom ?? 0) + 8
    const nextTop = top + target.offsetHeight <= limit ? limit : top
    window.scrollBy({ top: target.getBoundingClientRect().top - nextTop, behavior: 'instant' })
  }, [mineOnly, waiting])
  useLayoutEffect(() => {
    const toolbar = nav.current
    const header = document.querySelector<HTMLElement>(wide ? '.spine' : '.m-top')
    if (!toolbar || !header) return
    const container = toolbar.parentElement
    let top = 0
    const follow = () => {
      const rect = toolbar.getBoundingClientRect()
      toolbar.classList.toggle('is-pinned', rect.top <= top + 0.5)
      const line = rect.bottom + 30
      const passed = Array.from(document.querySelectorAll<HTMLElement>('.week-stage .day-sec'))
        .filter(el => el.getBoundingClientRect().top <= line)
      const last = passed.at(-1)
      if (last) setSelectedDay(Number(last.id.slice(8)))
    }
    // 顶栏随窗口宽度和字体变化，吸顶背景与日期跳转共用实际高度
    const measure = () => {
      top = header.getBoundingClientRect().height
      toolbar.style.top = top + 'px'
      container?.style.setProperty('--week-offset', (top + toolbar.offsetHeight + 10) + 'px')
      follow()
    }
    const observer = new ResizeObserver(measure)
    observer.observe(header)
    observer.observe(toolbar)
    measure()
    window.addEventListener('scroll', follow, { passive: true })
    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', follow)
      container?.style.removeProperty('--week-offset')
    }
  }, [wide])
  const goDay = (id: number) => {
    if (!visible.some(day => day.id === id)) return
    setSelectedDay(id)
    section(id)?.scrollIntoView({ block: 'start', behavior: 'instant' })
  }
  const stale = result && Date.now() - result.updatedAt >= CALENDAR_TTL

  const renderDaySection = (day: typeof visible[number], vertical = false): JSX.Element => (
    <section key={day.id} id={`day-sec-${day.id}`} className="day-sec">
      <DayHead day={day} today={day.id === todayId} />
      {mineOnly && !day.items.length ? (
        <div className="week-empty">
          {WEEKDAY_NAMES[day.id]}没有追的番
          <button className="btn btn-sm" onClick={() => {
            setSelectedDay(day.id)
            changeScope(false, day.id)
          }}>看当天全部</button>
        </div>
      ) : <FilmRow label={`${day.label}在播番剧`} itemCount={day.items.length} vertical={vertical}>
        <DayFilm
          day={day}
          today={day.id === todayId}
          canTrack={track.canTrack}
          tracked={track.tracked}
          onToggle={track.toggle}
          showTime
          watch={posterWatch}
        />
      </FilmRow>}
    </section>
  )

  const searchField = (
    <div className="week-search">
      <div className="field-row calendar-search">
        <Ic name="search" cls="ic ic-sm calendar-search-ic" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
          placeholder={wide ? '搜索本季番名' : '搜索本季'}
          aria-label="在本季周历里搜索番名"
          enterKeyHint="search"
        />
        {searching && (
          <button type="button" className="calendar-search-clear" aria-label="清空搜索" onClick={() => setQuery('')}>
            <Ic name="x" cls="ic ic-sm" />
          </button>
        )}
      </div>
    </div>
  )

  return (
    <>
      <header className="sketch-hero week-hero">
        <div className="week-tools">
          <h1 className="title-sketch">番剧周历</h1>
          <button className="week-history" onClick={() => navigate('history')}>往期 ›</button>
          {wide && <div role="group" aria-label="浏览方式" className="week-layout">
            {(['horizontal', 'vertical'] as const).map(mode => (
              <button key={mode} aria-pressed={layoutMode === mode} onClick={() => setDesktopLayout(mode)}>
                {mode === 'horizontal' ? '横向' : '纵向'}
              </button>
            ))}
          </div>}
          <button onClick={() => load('force')} disabled={refreshing} aria-label="刷新周历">
            <Ic name="refresh" cls={refreshing ? 'ic animate-spin' : 'ic'} />
          </button>
        </div>
        {wide && searchField}
        {!legacySprite && <SketchSheet
          src="/assets/pop/calendar.webp"
          className="sketch-hero-art"
          paint={book.paint}
          sheetRef={book.heroRef}
          sign={book.paint >= 1 ? '紗霧' : undefined}
        />}
      </header>

      {sourceWatch.modals}

      {(error || track.error) && (
        <p className="form-note err mt8" aria-live="polite">
          ⚠ {error ?? track.error}
        </p>
      )}

      {result && (stale || result.scheduleWarning) && (
        <p role="status" className="muted">{result.scheduleWarning || '周历已超过一周未更新，排片可能有变'}</p>
      )}
      <nav className="week-nav" ref={nav} aria-label="本季放送">
        <div className="week-scope" role="radiogroup" aria-label="番剧范围">
          {[false, true].map(mine => (
            <label key={String(mine)}>
              <input type="radio" name="week-scope" checked={mineOnly === mine}
                disabled={mine && !track.canTrack} onChange={() => changeScope(mine)} />
              <span>{mine ? '我的' : '全部'}</span>
            </label>
          ))}
        </div>
        {!wide && searchField}
        <div className="week-dates">
          {days?.map(day => (
            <button key={day.id} className={`dstamp${active?.id === day.id ? ' on' : ''}${todayId === day.id ? ' today' : ''}`}
              aria-controls={(!waiting && (!searching || day.items.length)) ? `day-sec-${day.id}` : undefined}
              aria-pressed={active?.id === day.id} aria-current={day.id === todayId ? 'date' : undefined}
              aria-label={`${WEEKDAY_NAMES[day.id]}${day.id === todayId ? '今天' : ''}${waiting ? '' : ' ' + day.items.length + '部'}`}
              disabled={waiting || (searching && !day.items.length)} onClick={() => goDay(day.id)}>
              {WEEKDAY_NAMES[day.id]}
            </button>
          ))}
        </div>
      </nav>

      {!waiting && searching && result && !visible.length && (
        <div className="calendar-search-empty">
          <p className="muted">本季{mineOnly ? '追的番里' : ''}没有「{query.trim()}」</p>
          <button type="button" className="btn btn-sm btn-primary" onClick={openFindAnime}>
            <Ic name="search" cls="ic ic-sm" />
            去找番
          </button>
        </div>
      )}

      {waiting ? (!track.error && <p role="status">正在读取追番…</p>) : (
        <div className={`calendar-stage week-stage layout-${layoutMode}`}>
          {legacySprite && <LegacyCalendarRig layout={layoutMode} wide={wide} />}
          <div className="calendar-content">
            {visible.map(day => renderDaySection(day, layoutMode === 'vertical'))}
          </div>
        </div>
      )}

      {!legacySprite && <button
        type="button"
        className={`sketch-dock${book.shown ? ' on' : ''}`}
        onClick={onBackToTop}
        aria-label="回到顶部"
        tabIndex={book.docked ? 0 : -1}
      >
        <SketchSheet
          src="/assets/pop/calendar.webp"
          paper="polaroid"
          paint={book.paint}
          sheetRef={book.dockRef}
          sign={book.paint >= 1 ? '紗霧' : book.dayLabel ? `画到${book.dayLabel}…` : undefined}
        >
          <Ic name="arrow-up-to-line" cls="ic sketch-dock-arrow" />
        </SketchSheet>
      </button>}

      {loading && !result && (
        <div className="page-state">
          <Spinner size={36} />
          <p className="faint small">正在翻开这周的画稿…</p>
        </div>
      )}
      {error && !result && (
        <div className="page-state">
          <Ic name="alert" cls="ic" />
          <p className="small">周历加载失败：{error}</p>
          <button className="btn btn-sm" type="button" onClick={() => load('force')}>
            重试
          </button>
        </div>
      )}
    </>
  )
}

const ArrowIcon = ({ dir }: { dir: 'prev' | 'next' }): JSX.Element => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d={dir === 'prev' ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} />
  </svg>
)

export function FilmRow({
  label,
  itemCount,
  vertical = false,
  children,
}: {
  label: string
  itemCount: number
  vertical?: boolean
  children: React.ReactNode
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useDragScroll(ref)
  const pager = useFilmPager(ref, itemCount)

  // 拖动默认走 pointer 手势；箭头按钮是独立按钮，不冲突。
  const countLabel = pager.canNext
    ? `右边还有 ${pager.remainingNext} 部，点箭头继续看～`
    : '翻到最右边啦，往左看看吧～'

  return (
    <div className={`film-wrap${vertical ? ' vertical' : ''}`}>
      <span className="film-count" hidden={!pager.canNext && !pager.canPrev} aria-hidden="true">
        {countLabel}
      </span>
      <button
        type="button"
        className="film-nav prev"
        onClick={pager.goPrev}
        aria-label="上一屏番剧"
        hidden={!pager.canPrev}
      >
        <span className="nav-tape" />
        <ArrowIcon dir="prev" />
      </button>
      <div
        className={`film${vertical ? ' is-vertical' : ''}`}
        aria-label={label}
        ref={ref}
        onPointerDown={vertical ? undefined : drag.onPointerDown}
        onPointerMove={vertical ? undefined : drag.onPointerMove}
        onPointerUp={vertical ? undefined : drag.onPointerUp}
        onPointerCancel={vertical ? undefined : drag.onPointerUp}
        onClickCapture={vertical ? undefined : drag.onClickCapture}
      >
        {children}
      </div>
      <button
        type="button"
        className="film-nav next"
        onClick={pager.goNext}
        aria-label="下一屏番剧"
        hidden={!pager.canNext}
      >
        <span className="nav-tape" />
        <ArrowIcon dir="next" />
      </button>
    </div>
  )
}

// ── 日节头（缎带 + 日期 + 部数），整周纵览与手机选天共用 ────────────────────────
function DayHead({ day, today }: { day: { id: number; label: string; items: CalendarItem[] }; today: boolean }): JSX.Element {
  return (
    <div className="day-head">
      <span className={`ribbon${today ? ' sakura' : ''}`}>
        {today ? (
          <>
            <Ic name="star" cls="ic ic-sm" />
            今天 · {WEEKDAY_NAMES[day.id]}
          </>
        ) : (
          day.label
        )}
      </span>
      <span className="font-hand muted">
        {day.items.length} 部
      </span>
      <hr className="hr-dash" />
      <span className="sparkle">✦</span>
    </div>
  )
}

export function DayFilm({
  day,
  today,
  canTrack,
  tracked,
  onToggle,
  mineOnly,
  showTime,
  watch,
  season,
}: {
  day: { id: number; items: Airing[] }
  today?: boolean
  canTrack: boolean
  tracked: Set<number>
  onToggle: (item: CalendarItem, weekday: number) => void
  showTime?: boolean
  mineOnly?: boolean
  watch?: PosterWatch
  season?: string
}): JSX.Element {
  const { user } = useAuth()
  if (day.items.length === 0) {
    return <div className="film-empty faint">{mineOnly ? '这一天没有你追的番' : '这一天没有排片'}</div>
  }
  return (
    <>
      {day.items.map((item, index) => (
        <Poster
          key={item.id}
          item={item}
          broadcast={showTime ? item : undefined}
          weekday={day.id}
          canTrack={canTrack}
          tracked={tracked.has(item.id)}
          onToggle={onToggle}
          watch={watch}
          season={season}
          eager={!!today && index < 6}
          coverExtra={user?.admin ? <Suspense fallback={null}><ExternalWatchEditButton bgmId={item.id} title={item.name_cn || item.name} season={season} onCover /></Suspense> : undefined}
        />
      ))}
    </>
  )
}

export interface PosterWatch {
  tracksById: Map<number, Track>
  bindings: Record<SourceId, Record<number, SourceBinding>>
  locating: { source: SourceId; bgmId: number } | null
  onOpenSource?: (t: Track) => void
  onContinue: (t: Track, source: SourceId, mode: WatchMode, rebind?: boolean) => void
}

// 没追的番也能「试看」：没有进度，按第 1 话开；绑定仍按 bgmId 落库，之后追上直接沿用。
function trialTrack(item: CalendarItem): Track {
  const now = Date.now()
  return {
    bgmId: item.id, status: 'considering', episode: 1, totalEpisodes: item.episodes > 0 ? item.episodes : null,
    title: item.name, titleCn: item.name_cn, cover: item.cover, airWeekday: 0, airDate: item.airDate, score: item.score,
    bgmTags: [], userTags: [], aliases: [], observeCount: 0, subjectType: 'anime',
    goodEpisodes: [], goodEpisodeNotes: {}, favorite: 0, createdAt: now, updatedAt: now,
  }
}

// ── 拍立得海报卡（追番圆章常驻，无 hover 依赖） ──────────────────────────────────
export function Poster({
  item,
  weekday,
  canTrack,
  tracked,
  onToggle,
  watch,
  meta,
  season,
  coverExtra,
  onDetails,
  details,
  onRelated,
  coverScope,
  onCoverPreview,
  located,
  broadcast,
  deferCover,
  eager,
}: {
  item: CalendarItem
  weekday: number
  canTrack: boolean
  tracked: boolean
  onToggle: (item: CalendarItem, weekday: number) => void
  watch?: PosterWatch
  meta?: string[]
  season?: string
  coverExtra?: React.ReactNode
  onDetails?: () => void
  details?: React.ReactNode
  onRelated?: () => void
  coverScope?: string
  onCoverPreview?: (trigger: HTMLButtonElement) => void
  located?: boolean
  broadcast?: Airing
  deferCover?: boolean
  eager?: boolean
}): JSX.Element {
  const displayTitle = item.name_cn || item.name
  const previewTrigger = (content: JSX.Element) => (
    <button type="button" className="catalog-cover-trigger" aria-label={`预览 ${displayTitle} 的封面`} aria-haspopup="dialog" onClick={event => onCoverPreview?.(event.currentTarget)}>
      {content}
    </button>
  )
  const coverImage = !item.cover ? <div className="cover-ph">☆</div> : coverScope && onCoverPreview
    ? deferCover ? previewTrigger(<span className="catalog-art" data-state="loading" />)
      : <CatalogCover scope={coverScope} raw={item.cover} id={item.id} role="card" trigger={previewTrigger} />
    : <CoverImage className="cover-img" {...coverImageProps(item.cover, item.id)} alt={`${displayTitle} 封面`} loading={eager ? 'eager' : 'lazy'} fetchPriority={eager ? 'high' : undefined} decoding="async" draggable={false} />
  const download = !item.downloadBlocked && <CatalogDownloadButton id={item.id} title={displayTitle} season={season} />
  const on = tracked
  const watchTrack = watch?.tracksById.get(item.id) ?? trialTrack(item)
  const bound: Partial<Record<SourceId, SourceBinding>> = {}
  if (watch) {
    for (const src of SOURCES) {
      const b = watch.bindings[src.id][item.id]
      if (b) bound[src.id] = b
    }
  }

  return (
    <article className={`poster${on ? ' tracked' : ''}${located ? ' is-located' : ''}`}>
      <div className="cover">
        {coverImage}
        {coverExtra}
        {canTrack && (
          <button
            type="button"
            className={`track-btn${on ? ' on' : ''}`}
            onClick={() => onToggle(item, weekday)}
            aria-label={on ? '取消追番' : '追番'}
            title={on ? '取消追番' : '加入我的追番'}
          >
            <Ic name={on ? 'check' : 'plus'} cls="ic" />
          </button>
        )}
      </div>
      {onDetails ? (
        <button type="button" className="poster-title poster-details-link" title="查看作品简介" aria-label={`查看 ${displayTitle} 的简介`} onClick={onDetails}>{displayTitle}</button>
      ) : <div className="poster-title" title={displayTitle}>{displayTitle}</div>}
      <div className="poster-info">
        {broadcast ? (
          <span className={broadcast.time ? 'week-time' : 'week-time unknown'}>
            {broadcast.time ? (broadcast.nextDay ? '次日 ' : '预计 ') + broadcast.time : '时间待定'}
          </span>
        ) : meta
          ? <span className="poster-ep catalog-meta">{meta.map(field => <span key={field}>{field}</span>)}</span>
          : <span className="poster-ep">{item.episodes > 0 ? `全 ${item.episodes} 集` : '连载中'}</span>}
        {!onRelated && download}
      </div>
      {details}
      {onRelated && <div className="poster-tools">
        <button type="button" className="poster-related" onClick={onRelated}>相关作品</button>
        {download}
      </div>}
      {watch && !canTrack && (
        <div className="poster-watch">
          <button type="button" className="btn btn-sm" onClick={() => requestAnimeWatch(item)}>
            <Ic name="play" cls="ic ic-sm" />登录后观看
          </button>
        </div>
      )}
      {watch && canTrack && (
        <div className="poster-watch">
          <ContinueWatchAction
            bgmId={watchTrack.bgmId}
            className={`btn btn-sm${on ? ' btn-primary' : ''}`}
            label={on ? '继续看' : '试看'}
            ep={watchEp(watchTrack)}
            layout={watchTrack.episodeLayout}
            bound={bound}
            locating={watch.locating?.bgmId === item.id}
            onOpen={watch.onOpenSource && (() => watch.onOpenSource?.(watchTrack))}
            onPick={(source, mode, rebind) => watch.onContinue(watchTrack, source, mode, rebind)}
          />
          <a className="btn btn-sm btn-ghost" href={`https://bgm.tv/subject/${item.id}`} target="_blank" rel="noreferrer" title="在 Bangumi 查看详情">
            <Ic name="external" cls="ic ic-sm" />
            BGM
          </a>
        </div>
      )}
    </article>
  )
}
