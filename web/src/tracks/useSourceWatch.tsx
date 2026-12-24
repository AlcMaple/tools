import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type {
  OnlineSource,
  SourceBinding,
  SourceCandidate,
  SourceId,
  SourceSearchHit,
  Track,
  WatchMode,
} from '../api'
import { SOURCES, sourceById } from '../api'
import { isRecentAir } from '../../shared/anime-age'
import { useAuth } from '../auth'
import { loadBindings, saveBindingsCache } from '../tracksSync'
import { sourceEp, suggestEpOffset, watchEp } from './common'
import type { PickerFlow, SearchFlow } from './sourceModals'

const SourceBindPickerModal = lazy(async () => ({ default: (await import('./sourceModals')).SourceBindPickerModal }))
const SourceSearchModal = lazy(async () => ({ default: (await import('./sourceModals')).SourceSearchModal }))

// 「继续看 / 试看」的共用流程：源绑定表、片源定位、候选 / 搜索弹窗。
// 我的追番和番剧周历都走这一份，请求预算、绑定缓存和弹窗行为才不会出现两套。

// 定位用的标题集合 —— 中文名 / 别名最可能对上简体中文站,日文原名兜底。
const titlesOf = (t: Track): string[] => [t.titleCn, ...t.aliases, t.title].filter(Boolean)

// 「新番 / 老番」分流 —— 源站的番剧周表只列**在播**的番,老番在里面必然查不到,
// 拿老番去走一趟周表定位是纯浪费(冷缓存那次还要等源站抓 7 天)。判据见 shared/anime-age.ts,
// 跟服务端「要不要自动填总集数」用的是同一把尺,不要在这儿另立一套。
const isRecentAnime = (t: Track): boolean => isRecentAir(t.airDate)

type Bindings = Record<SourceId, Record<number, SourceBinding>>
const EMPTY_BINDINGS: Bindings = { xifan: {}, girigiri: {} }

export function useSourceWatch(onError: (message: string) => void): {
  bindings: Record<SourceId, Record<number, SourceBinding>>
  locating: { source: SourceId; bgmId: number } | null
  continueWatch: (source: OnlineSource, t: Track, mode: WatchMode, rebind?: boolean) => void
  startSearch: (flow: SearchFlow) => void
  modals: JSX.Element
} {
  const { user } = useAuth()
  const owner = user?.id
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const reportError = useRef(onError)
  reportError.current = onError
  const [snapshot, setSnapshot] = useState<{ owner: number; bindings: Bindings }>()
  const bindings = snapshot?.owner === owner ? snapshot?.bindings ?? EMPTY_BINDINGS : EMPTY_BINDINGS
  const loads = useRef<Partial<Record<SourceId, () => void>>>({})
  const writes = useRef(new Map<SourceId, symbol>())
  const [locating, setLocating] = useState<{ source: SourceId; bgmId: number } | null>(null)
  const locateRequest = useRef<AbortController | null>(null)
  useEffect(() => () => locateRequest.current?.abort(), [user?.id])
  const [pickerFlow, setPickerFlow] = useState<PickerFlow | null>(null)
  const [searchFlow, setSearchFlow] = useState<SearchFlow | null>(null)

  const setBindings = (edit: (prev: Bindings) => Bindings): void => {
    if (owner === undefined) return
    setSnapshot(prev => ownerRef.current !== owner ? prev : {
      owner, bindings: edit(prev?.owner === owner ? prev.bindings : EMPTY_BINDINGS),
    })
  }

  useEffect(() => {
    setPickerFlow(null)
    setSearchFlow(null)
    setLocating(null)
    if (owner === undefined) return
    let lastRefresh = 0
    const refresh = (): void => {
      if (document.hidden || Date.now() - lastRefresh < 1000) return
      lastRefresh = Date.now()
      for (const source of SOURCES) {
        if (writes.current.has(source.id)) continue
        loads.current[source.id]?.()
        loads.current[source.id] = loadBindings(source.id, owner, data => {
          setSnapshot(prev => ownerRef.current !== owner ? prev : {
            owner, bindings: { ...(prev?.owner === owner ? prev.bindings : EMPTY_BINDINGS), [source.id]: data },
          })
        }, message => {
          if (ownerRef.current === owner) reportError.current(message)
        })
      }
    }
    refresh()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      for (const stop of Object.values(loads.current)) stop?.()
      loads.current = {}
      writes.current.clear()
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [owner])

  // 稀饭新版搜索不再需要验证码，未绑定或重新绑定都直接搜，不再额外等待周表。
  // Girigiri 仍保留新番周表候选；候选由用户确认，不自动绑定。
  const continueWatch = (source: OnlineSource, t: Track, mode: WatchMode, rebind = false): void => {
    if (locating != null) return
    // 已绑定：直接开 —— online 走播放页，source 跳源站站内页（都在用户点击手势内，不吃弹窗拦截）。
    // rebind = 用户在弹窗里点了「不对，重认」，跳过已有绑定，重新挑选。
    const bound = bindings[source.id][t.bgmId]
    if (bound && !rebind) {
      const ep = sourceEp(watchEp(t), bound)
      const url = mode === 'source'
        ? source.sourcePageUrl(bound.id, ep)
        : source.playPageUrl(bound.id, ep, t.bgmId)
      window.open(url, '_blank', 'noopener')
      return
    }
    if (source.id === 'xifan' || !isRecentAnime(t)) {
      setSearchFlow({ source: source.id, track: t, mode })
      return
    }
    locateRequest.current?.abort()
    const controller = new AbortController()
    locateRequest.current = controller
    setLocating({ source: source.id, bgmId: t.bgmId })
    source.locate(t.bgmId, titlesOf(t), rebind, controller.signal)
      .then((r) => {
        if (controller.signal.aborted || ownerRef.current !== owner) return
        if (r.bound && !rebind) {
          const b = { id: r.bound.id, name: r.bound.name, epOffset: r.bound.epOffset ?? 0, episodes: t.totalEpisodes }
          setBindings((prev) => ({ ...prev, [source.id]: { ...prev[source.id], [t.bgmId]: b } }))
          const ep = sourceEp(watchEp(t), b)
          const url = mode === 'source'
            ? source.sourcePageUrl(b.id, ep)
            : source.playPageUrl(b.id, ep, t.bgmId)
          window.open(url, '_blank', 'noopener')
        } else if (r.candidates.length) {
          setPickerFlow({ source: source.id, track: t, candidates: r.candidates, mode })
        } else {
          setSearchFlow({ source: source.id, track: t, mode })
        }
      })
      .catch((e: Error) => { if (!controller.signal.aborted && ownerRef.current === owner) onError(e.message) })
      .finally(() => { if (locateRequest.current === controller) setLocating(null) })
  }

  const offsetFor = (source: SourceId, bgmId: number) => (id: string): number => suggestEpOffset(bindings[source], bgmId, id)

  // 用户在选择框点了某个候选 = 确认绑定：落库 + 本地记下（卡片即变链接）。开播由候选行自身的链接完成。
  const confirmBind = (source: OnlineSource, t: Track, cand: SourceCandidate): void => {
    if (owner === undefined || ownerRef.current !== owner || writes.current.has(source.id)) return
    const write = Symbol()
    writes.current.set(source.id, write)
    loads.current[source.id]?.()
    const bgmId = t.bgmId
    const previous = bindings[source.id][bgmId]
    const epOffset = offsetFor(source.id, bgmId)(cand.id)
    const binding = { id: cand.id, name: cand.name, epOffset, episodes: t.totalEpisodes }
    const next = { ...bindings[source.id], [bgmId]: binding }
    setBindings((prev) => ({ ...prev, [source.id]: next }))
    setPickerFlow(null)
    void source.bind(bgmId, cand.id, cand.name, epOffset).then(() => {
      if (ownerRef.current === owner) saveBindingsCache(source.id, owner, next)
    }).catch((e: Error) => {
      if (ownerRef.current !== owner) return
      onError(e.message)
      setBindings((prev) => {
        const nextSrc = { ...prev[source.id] }
        if (previous) nextSrc[bgmId] = previous
        else delete nextSrc[bgmId]
        return { ...prev, [source.id]: nextSrc }
      })
    }).finally(() => {
      if (writes.current.get(source.id) === write) writes.current.delete(source.id)
    })
  }

  // 搜索结果也走一次显式确认:点结果行时先落绑定,**再用原生链接**打开播放页 ——
  // 异步请求会吃掉浏览器的弹窗手势。
  const confirmSearchBind = (source: OnlineSource, hit: SourceSearchHit): void => {
    const flow = searchFlow
    if (!flow) return
    const remarks = [hit.episode, hit.year, hit.area].filter(Boolean).join(' · ')
    setSearchFlow(null)
    confirmBind(source, flow.track, { id: hit.id, name: hit.name, day: 0, remarks, score: 0 })
  }

  const modals = (
    <Suspense fallback={null}>
      {pickerFlow && (
        <SourceBindPickerModal
          source={sourceById(pickerFlow.source)}
          flow={pickerFlow}
          offsetFor={offsetFor(pickerFlow.source, pickerFlow.track.bgmId)}
          onPick={(cand) => confirmBind(sourceById(pickerFlow.source), pickerFlow.track, cand)}
          onSearch={() => {
            setSearchFlow({ source: pickerFlow.source, track: pickerFlow.track, mode: pickerFlow.mode, agentAction: pickerFlow.agentAction })
            setPickerFlow(null)
          }}
          onClose={() => setPickerFlow(null)}
        />
      )}

      {searchFlow && (
        <SourceSearchModal
          source={sourceById(searchFlow.source)}
          flow={searchFlow}
          offsetFor={offsetFor(searchFlow.source, searchFlow.track.bgmId)}
          onPick={(hit) => confirmSearchBind(sourceById(searchFlow.source), hit)}
          onClose={() => setSearchFlow(null)}
        />
      )}
    </Suspense>
  )

  return { bindings, locating, continueWatch, startSearch: setSearchFlow, modals }
}
