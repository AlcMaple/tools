import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AnimeHit, CalendarItem, SourceBinding, SourceId, Track } from './api'
import { SOURCES, sourceById } from './api'
import { useAuth } from './auth'
import { toast } from './Toast'
import { loadTracks, reloadTracks } from './tracksSync'
import { ContinueWatchAction, WatchSourceDialog } from './tracks/WatchActions'
import { AddSearchModal } from './tracks/addSearchModal'
import { watchEp } from './tracks/common'
import { useSourceWatch } from './tracks/useSourceWatch'
import { clearWatchIntent, readWatchIntent, rememberWatchIntent } from './watchIntent'
import { CANCEL_WATCH_EVENT, OPEN_EVENT, WATCH_EVENT, type WatchRequest } from './findAnimeEvents'
import { Ic, Spinner } from './SketchIcon'
import { externalWatchHref, useExternalWatch } from './externalWatch'

// 新用户还没有追番列表，不会想到去「我的追番」里找加番；很多人也只是想搜到就看。
// 所以找番挂在全站壳上，任何页面都能打开，结果行同时给「试看」和「追番」。

// 与周历「试看」同一口径：没有进度按第 1 话开，绑定仍按 bgmId 落库，之后追上直接沿用
function trialTrack(hit: AnimeHit): Track {
  const now = Date.now()
  return {
    bgmId: hit.bgmId, status: 'considering', episode: 1, totalEpisodes: null,
    title: hit.name, titleCn: hit.nameCn, cover: '', airWeekday: 0, airDate: hit.date, score: hit.score,
    bgmTags: [], userTags: [], aliases: [], observeCount: 0, subjectType: 'anime',
    goodEpisodes: [], goodEpisodeNotes: {}, favorite: 0, createdAt: now, updatedAt: now,
  }
}

export function FindAnime({ onLogin, initialOpen, initialWatch, onReady }: { onLogin: () => void; initialOpen?: boolean; initialWatch?: WatchRequest | null; onReady?: () => void }): JSX.Element | null {
  const { user, ready } = useAuth()
  const [open, setOpen] = useState(false)
  const [pendingWatch, setPendingWatch] = useState<CalendarItem | null>(readWatchIntent)
  const [tracksReady, setTracksReady] = useState(false)
  const [tracksError, setTracksError] = useState<string | null>(null)
  const [tracksById, setTracksById] = useState<Map<number, Track>>(new Map())
  const { bindings, locating, continueWatch, modals } = useSourceWatch((message) => toast(message, { err: true }))
  const external = useExternalWatch()

  const closePending = (): void => { setPendingWatch(null); clearWatchIntent() }
  useEffect(() => {
    if (pendingWatch && ready && !user) onLogin()
  }, [pendingWatch, ready, user, onLogin])

  const handleWatch = (detail: WatchRequest): void => {
    const anime = rememberWatchIntent(detail)
    if (!anime) return
    if (user && external.phase === 'ready' && external.ids.has(anime.id)) {
      clearWatchIntent()
      setOpen(false); setPendingWatch(null)
      const episode = detail.watchEpisode
      window.open(externalWatchHref(anime.id, Number.isSafeInteger(episode) && episode! > 0 ? episode! : 'current'), '_blank', 'noopener')
      return
    }
    setOpen(false); setTracksReady(false); setTracksError(null); setPendingWatch(anime)
  }
  const handleOpen = (): void => (user ? setOpen(true) : onLogin())
  const initWatchRef = useRef(handleWatch)
  initWatchRef.current = handleWatch
  const initOpenRef = useRef(handleOpen)
  initOpenRef.current = handleOpen

  useEffect(() => {
    const onWatch = (event: Event): void => handleWatch((event as CustomEvent<WatchRequest>).detail)
    const onCancel = (): void => { setPendingWatch(null); clearWatchIntent() }
    window.addEventListener(WATCH_EVENT, onWatch)
    window.addEventListener(CANCEL_WATCH_EVENT, onCancel)
    return () => {
      window.removeEventListener(WATCH_EVENT, onWatch)
      window.removeEventListener(CANCEL_WATCH_EVENT, onCancel)
    }
  }, [user, external.phase, external.ids])

  useEffect(() => {
    // 试看开播会换页，弹窗不能留在播放页上
    const onLeave = (): void => { setOpen(false); setPendingWatch(null); clearWatchIntent() }
    const onOpen = (): void => handleOpen()
    window.addEventListener(OPEN_EVENT, onOpen)
    window.addEventListener('hashchange', onLeave)
    return () => {
      window.removeEventListener(OPEN_EVENT, onOpen)
      window.removeEventListener('hashchange', onLeave)
    }
  }, [user, onLogin])

  useEffect(() => {
    if (!user) {
      setOpen(false)
      setTracksById(new Map())
      setTracksReady(false)
      return
    }
    if (!open && !pendingWatch) return
    setTracksReady(false); setTracksError(null)
    return loadTracks(user.username, (ts) => {
      setTracksById(new Map(ts.map((t) => [t.bgmId, t]))); setTracksReady(true)
    }, (e) => { setTracksError(e); if (e && !pendingWatch) toast(e, { err: true }) }, undefined, saved => {
      setTracksById(prev => new Map(prev).set(saved.bgmId, saved))
    })
  }, [user, open, pendingWatch])

  useEffect(() => {
    onReady?.()
    if (initialWatch) initWatchRef.current(initialWatch)
    else if (initialOpen) initOpenRef.current()
  }, [])

  const renderTry = (hit: AnimeHit): JSX.Element => {
    const t = tracksById.get(hit.bgmId) ?? trialTrack(hit)
    const bound: Partial<Record<SourceId, SourceBinding>> = {}
    for (const s of SOURCES) {
      const b = bindings[s.id][hit.bgmId]
      if (b) bound[s.id] = b
    }
    return (
      <ContinueWatchAction
        bgmId={t.bgmId}
        className="btn btn-sm btn-ghost find-try"
        label={tracksById.has(hit.bgmId) ? '继续看' : '试看'}
        ep={watchEp(t)}
        bound={bound}
        locating={locating?.bgmId === hit.bgmId}
        onPick={(source, mode, rebind) => continueWatch(sourceById(source), t, mode, rebind)}
      />
    )
  }

  const pendingTrack = pendingWatch ? tracksById.get(pendingWatch.id) ?? trialTrack({ bgmId: pendingWatch.id, name: pendingWatch.name, nameCn: pendingWatch.name_cn, date: pendingWatch.airDate, score: pendingWatch.score }) : null
  const pendingBound: Partial<Record<SourceId, SourceBinding>> = {}
  if (pendingWatch) for (const source of SOURCES) {
    const binding = bindings[source.id][pendingWatch.id]
    if (binding) pendingBound[source.id] = binding
  }
  if (!user) return null
  return (
    <>
      {open && (
        <AddSearchModal
          key={user.id}
          account={user}
          trackedIds={new Set(tracksById.keys())}
          onAddCustom={() => Promise.resolve()}
          renderTry={renderTry}
          onClose={() => setOpen(false)}
        />
      )}
      {pendingWatch && pendingTrack && (tracksReady && external.phase === 'ready' && external.ids.has(pendingWatch.id) ? createPortal(
        <div className="dlg-backdrop open"><div className="dlg" role="dialog" aria-modal="true" aria-label="观看番剧">
          <button type="button" className="dlg-close" aria-label="关闭" onClick={closePending}><Ic name="x" /></button>
          <h3 className="dlg-title">{pendingWatch.name_cn || pendingWatch.name}</h3>
          <a className="btn btn-primary" href={externalWatchHref(pendingWatch.id, watchEp(pendingTrack))} target="_blank" rel="noreferrer" onClick={closePending}>观看第 {watchEp(pendingTrack)} 集</a>
        </div></div>, document.body
      ) : tracksReady && external.phase === 'ready' ? (
        <WatchSourceDialog title={pendingWatch.name_cn || pendingWatch.name} ep={watchEp(pendingTrack)} layout={pendingTrack.episodeLayout} bound={pendingBound}
          onClose={closePending} onPick={(source, mode, rebind) => continueWatch(sourceById(source), pendingTrack, mode, rebind)} />
      ) : createPortal(
        <div className="dlg-backdrop open"><div className="dlg" role="dialog" aria-modal="true" aria-label="读取观看进度">
          <button type="button" className="dlg-close" aria-label="关闭" onClick={closePending}><Ic name="x" /></button>
          <h3 className="dlg-title">{pendingWatch.name_cn || pendingWatch.name}</h3>
          <p role="status">{tracksError || external.error || '正在读取观看进度…'}</p>
          {tracksError ? <button type="button" className="btn btn-sm" onClick={() => { setTracksError(null); reloadTracks(user.username) }}>重新读取</button> : external.phase === 'error' ? <button type="button" className="btn btn-sm" onClick={external.retry}>重新读取</button> : <Spinner size={24} />}
        </div></div>, document.body
      ))}
      {modals}
    </>
  )
}
