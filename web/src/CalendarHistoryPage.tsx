import { useEffect, useMemo, useRef, useState } from 'react'
import { spriteSrc, useSpriteStyle } from './sprites'
import { fetchSeason, fetchSeasons, type SeasonResult, type SeasonSummary } from './api'
import { DayFilm, FilmRow } from './CalendarPage'
import { navigate } from './router'
import { Ic, Spinner } from './SketchIcon'
import { useTrackToggle } from './useTrackToggle'

const SEASONS = [
  { q: 0, kanji: '冬', month: 1 },
  { q: 1, kanji: '春', month: 4 },
  { q: 2, kanji: '夏', month: 7 },
  { q: 3, kanji: '秋', month: 10 },
] as const

const YEAR_WINDOW = 10

export function CalendarHistoryPage(): JSX.Element {
  const legacySprite = useSpriteStyle() === 'old'
  const [seasons, setSeasons] = useState<SeasonSummary[] | null>(null)
  const [pickedKey, setPickedKey] = useState<string | null>(null)
  const [mine, setMine] = useState(false)
  const [finished, setFinished] = useState(false)
  const [loaded, setLoaded] = useState<{ key: string; parts: SeasonResult[] } | null>(null)
  const cache = useRef(new Map<string, Promise<SeasonResult>>())
  const [error, setError] = useState<string | null>(null)
  const track = useTrackToggle()

  useEffect(() => {
    let live = true
    fetchSeasons()
      .then((list) => {
        if (!live) return
        setSeasons(list)
        // 周历页的季度条直接点进某一季：#/history?s=<key>
        const wanted = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('s')
        const first = list.find((s) => s.key === wanted) ?? list.find((s) => s.count !== null) ?? list[0]
        setPickedKey((prev) => prev ?? first?.key ?? null)
      })
      .catch((e: Error) => live && setError(e.message))
    return () => { live = false }
  }, [])

  const annual = pickedKey?.length === 4
  const year = Number(pickedKey?.slice(0, 4))
  const years = useMemo(() => [...new Set((seasons ?? []).map(s => s.year))].sort((a, b) => b - a), [seasons])
  const yearIdx = years.indexOf(year)
  const maxYearStart = Math.max(0, years.length - YEAR_WINDOW)
  const [yearStart, setYearStart] = useState(0)

  useEffect(() => {
    if (yearIdx < 0) return
    setYearStart((prev) => {
      const s = Math.min(prev, maxYearStart)
      if (yearIdx >= s && yearIdx < s + YEAR_WINDOW) return s
      return Math.min(maxYearStart, Math.floor(yearIdx / YEAR_WINDOW) * YEAR_WINDOW)
    })
  }, [yearIdx, maxYearStart])

  const clampedStart = Math.min(yearStart, maxYearStart)
  const visibleYears = years.length > YEAR_WINDOW ? years.slice(clampedStart, clampedStart + YEAR_WINDOW) : years
  const hasYearPager = years.length > YEAR_WINDOW
  const canNewer = clampedStart > 0
  const canOlder = clampedStart < maxYearStart
  const pageNewer = () => {
    if (!canNewer) return
    const isClampedTail = clampedStart === maxYearStart && maxYearStart % YEAR_WINDOW !== 0
    setYearStart(isClampedTail ? Math.floor((maxYearStart - 1) / YEAR_WINDOW) * YEAR_WINDOW : Math.max(0, clampedStart - YEAR_WINDOW))
  }
  const pageOlder = () => {
    if (!canOlder) return
    setYearStart(Math.min(maxYearStart, clampedStart + YEAR_WINDOW))
  }
  const inYear = useMemo(() => (seasons ?? []).filter(s => s.year === year).sort((a, b) => a.q - b.q), [seasons, year])
  const picked = inYear.find(s => s.key === pickedKey)
  const mineOnly = mine && track.canTrack
  const doneOnly = mineOnly && finished

  useEffect(() => {
    if (!pickedKey) return
    let live = true
    setError(null)
    // 全年只读已保存的季档，避免打开一年就触发多季在线回填
    const keys = annual ? inYear.filter(s => s.count !== null || cache.current.has(s.key)).map(s => s.key) : [pickedKey]
    const requests = keys.map(key => {
      const existing = cache.current.get(key)
      if (existing) return existing
      const request = fetchSeason(key).catch((e: Error) => {
        cache.current.delete(key)
        throw new Error(key + '：' + e.message)
      })
      cache.current.set(key, request)
      return request
    })
    Promise.all(requests)
      .then(parts => { if (live) setLoaded({ key: pickedKey, parts }) })
      .catch((e: Error) => { if (live) setError(e.message) })
    return () => { live = false }
  }, [pickedKey, annual, inYear])

  const parts = loaded?.key === pickedKey ? loaded?.parts : undefined
  const waiting = mineOnly && !track.ready
  const tracked = track.ready ? track.tracked : new Set<number>()
  const groups = useMemo(() => {
    const seen = new Set<number>()
    return (parts ?? []).flatMap(part => {
      const days = part.data.map(day => ({
        ...day,
        items: day.items.filter(item => {
          if (mineOnly && !track.tracked.has(item.id)) return false
          if (doneOnly && track.tracksById.get(item.id)?.status !== 'done') return false
          if (!annual) return true
          if (/^\d{4}-/.test(item.airDate) && Number(item.airDate.slice(0, 4)) !== year) return false
          if (seen.has(item.id)) return false
          seen.add(item.id)
          return true
        }),
      })).filter(day => day.items.length)
      // 保留每张海报的原季度和星期，下载与追番操作都依赖它们
      if (!annual) return days.map(day => ({ season: part.key, label: day.label, days: [day], count: day.items.length }))
      const slot = SEASONS.find(s => s.month === Number(part.key.slice(5)))!
      return days.length ? [{ season: part.key, label: slot.kanji + ' · ' + slot.month + '月番', days,
        count: days.reduce((n, day) => n + day.items.length, 0) }] : []
    })
  }, [parts, annual, year, mineOnly, doneOnly, track.tracked, track.tracksById])
  const count = groups.reduce((n, group) => n + group.count, 0)
  const pickYear = (y: number) => {
    const options = seasons?.filter(s => s.year === y) ?? []
    if (!options.length) return
    setPickedKey(annual ? String(y) : (options.find(s => s.q === picked?.q) ?? options[0]).key)
  }

  return (
    <>
      <header className="hist-head">
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('calendar')}>
          <Ic name="back" cls="ic ic-sm" />
          回到本周
        </button>
        <h1 className="title-sketch" style={{ fontSize: 34 }}>往期周历</h1>
      </header>

      {seasons && seasons.length === 0 && (
        <div className="tl-empty">
          <img className={legacySprite ? 'mascot' : undefined} src={spriteSrc('empty', legacySprite ? 'old' : 'new')} alt="" />
          <p>暂无往期周历</p>
        </div>
      )}

      {years.length > 0 && (
        <div className="hist-picker">
          <div className="hist-year-bar" role="group" aria-label="选择年份">
            <div className="hist-years">
              {visibleYears.map((y) => (
                <button
                  key={y}
                  type="button"
                  className={`hist-year-btn${y === year ? ' on' : ''}`}
                  aria-pressed={y === year}
                  onClick={() => pickYear(y)}
                >
                  {y}
                </button>
              ))}
            </div>
            {hasYearPager && (
              <div className="hist-year-pager">
                <button
                  type="button"
                  className="hist-year-page"
                  disabled={!canNewer}
                  onClick={pageNewer}
                  aria-label="查看较新年份"
                >
                  <Ic name="back" cls="ic ic-sm" />
                  <span>较新</span>
                </button>
                <button
                  type="button"
                  className="hist-year-page"
                  disabled={!canOlder}
                  onClick={pageOlder}
                  aria-label="查看更早年份"
                >
                  <span>更早</span>
                  <Ic name="back" cls="ic ic-sm hist-arrow-next" />
                </button>
              </div>
            )}
          </div>
          <div className="hist-tools">
            <div className="hist-seasons" role="group" aria-label="选择时段">
              <button type="button" className={`hist-chip${annual ? ' on' : ''}`} aria-pressed={annual}
                onClick={() => setPickedKey(String(year))}><b>全年</b></button>
              {SEASONS.map(s => {
                const item = inYear.find(entry => entry.q === s.q)
                const selected = item?.key === pickedKey
                return (
                  <button key={s.q} type="button" className={`hist-chip${selected ? ' on' : ''}`}
                    aria-pressed={selected} disabled={!item} onClick={() => item && setPickedKey(item.key)}>
                    <b>{s.kanji}</b><span>{s.month}月番</span>
                  </button>
                )
              })}
            </div>
            <div className="hist-filters">
              <div className="week-scope" role="radiogroup" aria-label="番剧范围">
                {[false, true].map(value => (
                  <label key={String(value)}>
                    <input type="radio" name="history-scope" checked={mineOnly === value}
                      disabled={value && !track.canTrack} onChange={() => setMine(value)} />
                    <span>{value ? '我的' : '全部'}</span>
                  </label>
                ))}
              </div>
              {mineOnly && (
                <button type="button" className="hist-done" aria-pressed={doneOnly} onClick={() => setFinished(!finished)}>
                  <span aria-hidden="true">{doneOnly ? '✓' : ''}</span>仅看完
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {error && <p className="form-note err mt8" aria-live="polite">⚠ {error}</p>}
      {track.error && <p className="form-note err mt8" aria-live="polite">⚠ {track.error}</p>}

      {!error && seasons?.length !== 0 && (!parts || waiting) && !(waiting && track.error) && (
        <div className="page-state" role="status">
          <Spinner size={36} />
          <p className="faint small">{waiting ? '正在读取追番…' : '正在读取周历…'}</p>
        </div>
      )}

      {parts && !waiting && !error && (
        <>
          <p className="hist-note font-hand" role="status">
            {year} 年 {annual ? '全年' : picked && SEASONS[picked.q].month + ' 月番'}
            {' · '}{doneOnly ? '看完' : mineOnly ? '我的' : '共'} {count} 部
            {annual && parts.length < 4 && ` · 已收录 ${parts.length} 季`}
            {!annual && parts[0]?.derived && ' · 按首播日推算，不含跨季续播'}
            {!annual && parts[0]?.current && ' · 本季更新中'}
          </p>
          {!groups.length && <p className="page-state muted">
            {!parts.length ? '这一年还没有已收录的周历' : doneOnly ? '没有标记为「看完」的番剧' : mineOnly ? '这段时间没有你追的番剧' : '暂无符合条件的新番'}
          </p>}
          {groups.map(group => (
            <section key={group.season + group.label} className="day-sec hist-group">
              <div className="day-head">
                <span className="ribbon">{group.label}</span>
                <span className="font-hand muted">{group.count} 部</span>
                <hr className="hr-dash" />
                <span className="sparkle">✦</span>
              </div>
              <FilmRow label={group.label + '番剧'} itemCount={group.count} vertical>
                {group.days.map(day => (
                  <DayFilm key={day.id} day={day} season={group.season} canTrack={track.canTrack}
                    tracked={tracked} onToggle={track.toggle} />
                ))}
              </FilmRow>
            </section>
          ))}
        </>
      )}
    </>
  )
}
