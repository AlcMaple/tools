import { CatalogCover } from './CatalogCover'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CalendarItem, CalendarResult, SeasonSummary, CalendarWeekday, SourceBinding, SourceId, Track, WatchMode } from './api'
import { SOURCES, coverUrl, fetchCalendar, fetchSeasons, sourceById } from './api'
import { useAuth } from './auth'
import { ExternalWatchEditButton } from './CatalogExternalWatch'
import { openFindAnime, requestAnimeWatch } from './FindAnime'
import { ContinueWatchAction } from './tracks/TrackCard'
import { watchEp } from './tracks/common'
import { useSourceWatch } from './tracks/useSourceWatch'
import { useTrackToggle } from './useTrackToggle'
import { navigate } from './router'
import { cacheGet, cacheSet } from './dataCache'
import { Ic, Spinner } from './SketchIcon'
import { CatalogDownloadButton } from './CatalogDialog'
import { toast } from './Toast'
import { useIsWide } from './useMediaQuery'
import { SketchSheet } from './SketchSheet'
import { LegacyCalendarRig, useSpriteStyle } from './sprites'

// 皮肤 = 原型稿 index.html（番剧周历）：横向海报胶片，页头一格插画，另有纵向布局。
// 横向布局保留日期章选天（窄屏）和每周一行胶片（宽屏）；纵向布局一次展开七天。
// 数据流与旧版一致：
// 7 天缓存窗口 + 刷新绕过缓存；追番角标常驻（不依赖 hover），乐观更新后由 tracksSync 校正。

// 周历数据信 7 天的缓存窗口——跟服务端自己的 7 天缓存一致（本季内 BGM 会补番，往期快照也靠它续写）。BGM 是外部接口，
// 缓存没过期就没必要发请求（唯一主动绕过缓存的入口是「刷新」按钮）。
const CALENDAR_CACHE_KEY = 'calendar'
const CALENDAR_TTL = 7 * 24 * 60 * 60_000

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

const SEASON_KANJI = ['冬', '春', '夏', '秋']

// 搜索比对忽略大小写、空格和常见标点，「Re:从零」「re 从零」都能命中
const normalizeTitle = (s: string): string => s.toLowerCase().replace(/[\s·・:：!！?？,，.。'"「」『』《》\-_~～]/g, '')

function todayBgmId(): number {
  const d = new Date().getDay() // 0=周日..6=周六
  return d === 0 ? 7 : d
}

// 本周（含今天的自然周）周一到周日的月/日 —— 日期章上的手写数字。
function weekDates(): Record<number, { m: number; d: number }> {
  const now = new Date()
  const monday = new Date(now)
  monday.setDate(now.getDate() - ((now.getDay() + 6) % 7))
  const out: Record<number, { m: number; d: number }> = {}
  for (let i = 1; i <= 7; i++) {
    const dt = new Date(monday)
    dt.setDate(monday.getDate() + (i - 1))
    out[i] = { m: dt.getMonth() + 1, d: dt.getDate() }
  }
  return out
}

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
  const [result, setResult] = useState<CalendarResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [selectedDay, setSelectedDay] = useState(todayBgmId)
  const track = useTrackToggle()
  const sourceWatch = useSourceWatch(setError)
  const posterWatch: PosterWatch = {
    tracksById: track.tracksById,
    bindings: sourceWatch.bindings,
    locating: sourceWatch.locating,
    onContinue: (t, source, mode, rebind) => sourceWatch.continueWatch(sourceById(source), t, mode, rebind),
  }
  const dates = useMemo(weekDates, [])
  const todayId = useMemo(todayBgmId, [])
  // 默认保留截图里的横向布局；「纵向」是同一份数据的第二种浏览方式，选择会记住。
  const [layoutMode, setLayoutMode] = useState<CalendarLayout>(readCalendarLayout)
  const wide = useIsWide()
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
      window.localStorage.setItem(CALENDAR_LAYOUT_KEY, layoutMode)
    } catch {
      // 存储不可用时不影响本次切换。
    }
  }, [layoutMode])
  const load = (force = false): void => {
    if (force) setRefreshing(true)
    else if (!result) setLoading(true)
    setError(null)
    fetchCalendar(force)
      .then((r) => {
        setResult(r)
        cacheSet(CALENDAR_CACHE_KEY, r)
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => {
        setLoading(false)
        setRefreshing(false)
      })
  }

  useEffect(() => {
    const cached = cacheGet<CalendarResult>(CALENDAR_CACHE_KEY, CALENDAR_TTL)
    if (cached) {
      setResult(cached)
      setLoading(false)
      return
    }
    load()
  }, [])

  const [query, setQuery] = useState('')
  const [recentSeasons, setRecentSeasons] = useState<SeasonSummary[]>([])
  useEffect(() => {
    let live = true
    fetchSeasons()
      .then((list) => live && setRecentSeasons(list.filter((x) => !x.current).slice(0, 2)))
      // 季度条只是快捷入口，拿不到时「更多往期」照样能进往期页，不必打断周历
      .catch((e: Error) => console.error('[calendar] 往期季度列表获取失败', e))
    return () => { live = false }
  }, [])

  const mineOnly = onlyMine && track.canTrack
  const needle = normalizeTitle(query)
  const searching = needle.length > 0
  const days = useMemo(
    () =>
      result?.data.map((d) => ({
        ...d,
        items: d.items.filter(
          (i) =>
            (!mineOnly || track.tracked.has(i.id)) &&
            (!needle || normalizeTitle(i.name_cn).includes(needle) || normalizeTitle(i.name).includes(needle)),
        ),
      })),
    [result, mineOnly, track.tracked, needle],
  )
  const hitDays = searching ? (days ?? []).filter((d) => d.items.length > 0) : []
  const selected = days?.find((d) => d.id === selectedDay)
  const range = result
    ? `${dates[1].m}/${dates[1].d} – ${dates[7].m}/${dates[7].d}`
    : ''

  const renderDaySection = (day: CalendarWeekday, vertical = false): JSX.Element => (
    <section key={day.id} id={`day-sec-${day.id}`} className="day-sec">
      <DayHead day={day} date={dates[day.id]} today={day.id === todayId} />
      <FilmRow label={`${day.label}在播番剧`} itemCount={day.items.length} vertical={vertical}>
        <DayFilm
          day={day}
          canTrack={track.canTrack}
          tracked={track.tracked}
          onToggle={track.toggle}
          mineOnly={mineOnly}
          watch={posterWatch}
        />
      </FilmRow>
    </section>
  )

  return (
    <>
      <header className="sketch-hero">
        <div className="spread sketch-hero-body">
          <div className="calendar-heading">
            <div className="calendar-title-row">
            <h1 className="title-sketch" style={{ fontSize: 34 }}>
              番剧周历
            </h1>
            </div>
            <nav className="calendar-seasons" aria-label="切换季度">
              <span className="hist-chip on" aria-current="page">本季</span>
              {recentSeasons.map((x) => (
                <button key={x.key} type="button" className="hist-chip" onClick={() => navigate('history', `s=${encodeURIComponent(x.key)}`)}>
                  {x.year} {SEASON_KANJI[x.q]}
                </button>
              ))}
              <button type="button" className="hist-chip calendar-seasons-more" onClick={() => navigate('history')}>
                更多往期 <span aria-hidden="true">›</span>
              </button>
            </nav>
            <p className="muted small mt8">
              {range && (
                <>
                  本季 · {range} · {layoutMode === 'vertical' ? '查看整周排片' : '按日期浏览'}
                </>
              )}
              {result && (
                <>
                  {' '}
                  <span className="faint">
                    （{result.fromCache ? '缓存' : '刚拉取'}：{formatRelTime(result.updatedAt)}）
                  </span>
                </>
              )}
            </p>
          </div>
          <div className="row calendar-actions">
            <div className="seg calendar-layout-toggle" role="group" aria-label="浏览方式">
              <button
                type="button"
                className={layoutMode === 'horizontal' ? 'on' : ''}
                aria-pressed={layoutMode === 'horizontal'}
                onClick={() => setLayoutMode('horizontal')}
              >
                横向
              </button>
              <button
                type="button"
                className={layoutMode === 'vertical' ? 'on' : ''}
                aria-pressed={layoutMode === 'vertical'}
                onClick={() => setLayoutMode('vertical')}
              >
                纵向
              </button>
            </div>
            {track.canTrack && (
              <button
                type="button"
                className={`btn btn-sm${onlyMine ? ' btn-primary' : ''}`}
                aria-pressed={onlyMine}
                onClick={() => setOnlyMine((v) => !v)}
              >
                <span style={{ display: 'inline-grid' }}>
                  <span style={{ gridArea: '1/1', visibility: onlyMine ? 'hidden' : 'visible' }}>隐藏没追的</span>
                  <span style={{ gridArea: '1/1', visibility: onlyMine ? 'visible' : 'hidden' }}>显示全部</span>
                </span>
              </button>
            )}
            <button
              className="icon-btn"
              onClick={() => load(true)}
              disabled={refreshing}
              title="刷新周历（绕过缓存）"
              aria-label="刷新周历"
            >
              <Ic name="refresh" cls={refreshing ? 'ic animate-spin' : 'ic'} />
            </button>
              <button
                className="btn btn-sm"
                type="button"
                onClick={() => {
                  if (layoutMode === 'vertical' || wide) {
                    document.getElementById(`day-sec-${todayId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  } else {
                    setSelectedDay(todayId)
                  }
                  toast('已回到今天')
                }}
              >
                <Ic name="calendar" cls="ic ic-sm" />
                回到今天
              </button>
          </div>
        </div>
        {!legacySprite && <SketchSheet
          src="/assets/pop/calendar.webp"
          className="sketch-hero-art"
          paint={book.paint}
          sheetRef={book.heroRef}
          sign={book.paint >= 1 ? `${dates[todayId]?.m}.${dates[todayId]?.d} 紗霧` : undefined}
        />}
      </header>

      {sourceWatch.modals}

      {(error || track.error) && (
        <p className="form-note err mt8" aria-live="polite">
          ⚠ {error ?? track.error}
        </p>
      )}

      <div className="field-row calendar-search mt16">
        <Ic name="search" cls="ic ic-sm calendar-search-ic" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
          placeholder="在本季里找番名"
          aria-label="在本季周历里搜索番名"
          enterKeyHint="search"
        />
        {searching && (
          <button type="button" className="calendar-search-clear" aria-label="清空搜索" onClick={() => setQuery('')}>
            <Ic name="x" cls="ic ic-sm" />
          </button>
        )}
      </div>

      {searching && result && hitDays.length === 0 && (
        <div className="calendar-search-empty">
          <p className="muted">本季{mineOnly ? '追的番里' : ''}没有「{query.trim()}」</p>
          <button type="button" className="btn btn-sm btn-primary" onClick={openFindAnime}>
            <Ic name="search" cls="ic ic-sm" />
            去找番
          </button>
        </div>
      )}

      {searching ? (
        <div className="calendar-stage mt16 layout-vertical">
          <div className="calendar-content">
            <div className="calendar-vertical-view">{hitDays.map((day) => renderDaySection(day, true))}</div>
          </div>
        </div>
      ) : (
      <div className={`calendar-stage mt16 layout-${layoutMode}`}>
        {legacySprite && <LegacyCalendarRig layout={layoutMode} wide={wide} />}
        <div className="calendar-content">
          {layoutMode === 'vertical' ? (
            <div className="calendar-vertical-view">
              {days?.map((day) => renderDaySection(day, true))}
            </div>
          ) : wide ? (
            // 宽屏横向布局：每个星期独占一行，卡片可继续向右拖动，不让立绘把内容截断。
            days?.map((day) => renderDaySection(day))
          ) : (
            <>
              <DateStrip>
                {days?.map((day) => (
                  <button
                    key={day.id}
                    type="button"
                    className={`dstamp${day.id === selectedDay ? ' on' : ''}${day.id === todayId ? ' today' : ''}`}
                    onClick={() => setSelectedDay(day.id)}
                    title={`${day.label} · ${day.items.length} 部`}
                  >
                    <span className="dw">{day.label}</span>
                    <span className="dnum">{dates[day.id]?.d ?? ''}</span>
                    <span className="dc">{day.items.length} 部</span>
                    {day.id === todayId && (
                      <svg className="clip-today" aria-hidden="true">
                        <use href="#i-clip" />
                      </svg>
                    )}
                  </button>
                ))}
              </DateStrip>

              {selected && renderDaySection(selected)}
            </>
          )}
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
          sign={book.paint >= 1 ? `${dates[todayId]?.m}.${dates[todayId]?.d} 紗霧` : book.dayLabel ? `画到${book.dayLabel}…` : undefined}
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
          <button className="btn btn-sm" type="button" onClick={() => load(true)}>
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

function DateStrip({ children }: { children: React.ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useDragScroll(ref)
  return (
    <div
      className="date-strip"
      role="tablist"
      aria-label="选择日期"
      ref={ref}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerUp}
      onClickCapture={drag.onClickCapture}
    >
      {children}
    </div>
  )
}

// ── 日节头（缎带 + 日期 + 部数），整周纵览与手机选天共用 ────────────────────────
function DayHead({ day, date, today }: { day: { id: number; label: string; items: CalendarItem[] }; date: { m: number; d: number }; today: boolean }): JSX.Element {
  return (
    <div className="day-head">
      <span className={`ribbon${today ? ' sakura' : ''}`}>
        {today ? (
          <>
            <Ic name="star" cls="ic ic-sm" />
            今天
          </>
        ) : (
          day.label
        )}
      </span>
      <span className="font-hand muted">
        {date.m}/{date.d} · {day.items.length} 部在播
      </span>
      <hr className="hr-dash" />
      <span className="sparkle">✦</span>
    </div>
  )
}

export function DayFilm({
  day,
  canTrack,
  tracked,
  onToggle,
  mineOnly,
  watch,
  season,
}: {
  day: { id: number; items: CalendarItem[] }
  canTrack: boolean
  tracked: Set<number>
  onToggle: (item: CalendarItem, weekday: number) => void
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
      {day.items.map((item) => (
        <Poster
          key={item.id}
          item={item}
          weekday={day.id}
          canTrack={canTrack}
          tracked={tracked.has(item.id)}
          onToggle={onToggle}
          watch={watch}
          season={season}
          coverExtra={user?.admin ? <ExternalWatchEditButton bgmId={item.id} title={item.name_cn || item.name} season={season} onCover /> : undefined}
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
  deferCover,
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
  deferCover?: boolean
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
    : <img className="cover-img" src={coverUrl(item.cover)} alt={`${displayTitle} 封面`} loading="lazy" decoding="async" draggable={false} />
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
        {meta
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

// ── Helpers ────────────────────────────────────────────────────────────────────
function formatRelTime(ts: number): string {
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
