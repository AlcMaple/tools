import { askRemoveTrack } from './ConfirmAction'
import { useEffect, useRef, useState } from 'react'
import type { CalendarItem, Track, TrackStatus } from './api'
import { deleteTrack, putTrack } from './api'
import { isSharedAnimeId } from '../shared/shared-anime'
import { auth, useAuth } from './auth'
import { toast } from './Toast'
import { loadTracks, runTrackMutation } from './tracksSync'

// 周历页和往期周历页共用的「海报上点一下追 / 取消追」。
// 已追集合复用 TracksPage 同一套「秒开缓存 + 后台校验」（tracksSync.ts），两页共享
// 同一份 tracks:<username> 缓存，谁先加载过谁就替对方省一次请求。
export function useTrackToggle(): {
  ready: boolean
  canTrack: boolean
  tracked: Set<number>
  /** 已追番的完整记录，周历「继续看」按它的进度开播 */
  tracksById: Map<number, Track>
  error: string | null
  toggle: (item: CalendarItem, weekday: number, status?: TrackStatus) => void
} {
  const { user } = useAuth()
  // 已追的 bgmId —— 用来给海报画「已收藏」描边 / 切圆章按钮图标。未登录就是空集（按钮不显示）。
  const [tracked, setTracked] = useState<Set<number>>(new Set())
  const [tracksById, setTracksById] = useState<Map<number, Track>>(new Map())
  const [loadError, setLoadError] = useState<string | null>(null)
  const [writeError, setWriteError] = useState<string | null>(null)
  const [loadedFor, setLoadedFor] = useState<number | null>(null)
  const pending = useRef(new Set<number>())

  useEffect(() => {
    if (!user) {
      setLoadedFor(null)
      setTracked(new Set())
      setTracksById(new Map())
      setLoadError(null)
      return
    }
    return loadTracks(
      user.username,
      (ts) => {
        setLoadedFor(user.id)
        setTracked(new Set(ts.map((t) => t.bgmId)))
        setTracksById(new Map(ts.map((t) => [t.bgmId, t])))
      },
      setLoadError,
      undefined,
      saved => {
        setTracked(prev => new Set(prev).add(saved.bgmId))
        setTracksById(prev => new Map(prev).set(saved.bgmId, saved))
      },
    )
  }, [user])

  // 添加时角标先响应点击，移出则等服务端成功，成功提示等写入确认；共享列表先合并成功响应，再用全量校验收口。
  const toggle = async (item: CalendarItem, weekday: number, status: TrackStatus = 'watching'): Promise<void> => {
    if (!user || pending.current.has(item.id)) return
    const on = tracked.has(item.id)
    const title = item.name_cn || item.name
    if (on && (!await askRemoveTrack(title) || auth.user?.id !== user.id)) return
    pending.current.add(item.id)
    setWriteError(null)
    if (on) toast('正在移出追番…')
    else setTracked(prev => new Set(prev).add(item.id))
    void runTrackMutation(user.username, item.id, async () => {
      if (on) {
        return deleteTrack(item.id)
      } else {
        return putTrack(item.id, {
          status,
          title: item.name,
          titleCn: item.name_cn,
          ...(isSharedAnimeId(item.id) ? {} : { cover: item.cover }),
          airWeekday: weekday,
          airDate: item.airDate,
          score: item.score,
        }, { addOnly: true })
      }
    }).then(() => {
      toast(on ? '已取消追番' : `已把『${title}』加入追番`)
    }).catch((e: Error) => {
      setWriteError(e.message)
      setTracked(prev => {
        const next = new Set(prev)
        on ? next.add(item.id) : next.delete(item.id)
        return next
      })
      toast(e.message, { err: true })
    }).finally(() => pending.current.delete(item.id))
  }

  return { ready: loadedFor === user?.id, canTrack: !!user, tracked, tracksById, error: writeError ?? loadError, toggle }
}
