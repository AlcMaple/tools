// 本机同步基线按站点和账号保存，避免不同服务器或账号共用版本号。
import { useEffect, useRef, useState } from 'react'
import {
  animeTrackStore,
  useAnimeTrackList,
  type AnimeTrack,
} from '../stores/animeTrackStore'
import { ipcErrMsg, ModalShell } from '../pages/homework/shared'
import { fromWebSyncTracks, keepLocalBindings, webTrackChanges, webTrackSyncFingerprint, type WebTrackChanges } from '../utils/webTrackSync'

type SyncState = 'idle' | 'syncing' | 'synced' | 'error'
type Direction = 'push' | 'pull'

interface RemoteTracks {
  rev: number
  accountId: number
  origin: string
  tracks: AnimeTrack[]
}

interface ConfirmState {
  direction: Direction
  remote: RemoteTracks
  forceArmed: boolean
  localSnapshot: string
  changes?: WebTrackChanges
}

const accountScope = ({ accountId, origin }: Pick<RemoteTracks, 'accountId' | 'origin'>): string => `${origin}:${accountId}`
const baselineKey = (remote: Pick<RemoteTracks, 'accountId' | 'origin'>): string => `maple-web-tracks-baseline:${accountScope(remote)}`
const snapshotOf = webTrackSyncFingerprint

interface SyncBaseline { revision: number; snapshot: string; time: number | null }

function readBaseline(remote: Pick<RemoteTracks, 'accountId' | 'origin'>): SyncBaseline {
  const raw = localStorage.getItem(baselineKey(remote))
  if (!raw) return { revision: 0, snapshot: '', time: null }
  const parsed = JSON.parse(raw) as SyncBaseline
  if (!parsed || !Number.isSafeInteger(parsed.revision) || parsed.revision < 0 || typeof parsed.snapshot !== 'string') {
    throw new Error('上次同步记录不完整，请重新拉取网页版追番')
  }
  return parsed
}

export function WebTrackSyncBar(): JSX.Element | null {
  const tracks = useAnimeTrackList()
  const [account, setAccount] = useState<{ loggedIn: boolean; expired: boolean; username: string } | null>(null)
  const [state, setState] = useState<SyncState>('idle')
  const [message, setMessage] = useState('')
  const [remoteRev, setRemoteRev] = useState<number | null>(null)
  const [lastRev, setLastRev] = useState(0)
  const [lastSnapshot, setLastSnapshot] = useState('')
  const [lastTime, setLastTime] = useState<number | null>(null)
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const statusTimer = useRef<number>()

  useEffect(() => () => window.clearTimeout(statusTimer.current), [])

  useEffect(() => {
    window.webAccountApi.status()
      .then(setAccount)
      .catch(() => setAccount({ loggedIn: false, expired: false, username: '' }))
  }, [])

  // 主进程遇到 401 会清掉令牌并置「已失效」；这里只在登录态真的没了时才更新，
  // 网络错误之类仍是已登录，不改 account，避免重复触发读取。
  const refreshAccount = (): void => {
    window.webAccountApi.status()
      .then((next) => { if (!next.loggedIn) setAccount(next) })
      .catch(() => { /* 取不到状态就保持现状 */ })
  }

  useEffect(() => {
    if (!account?.loggedIn) return
    let cancelled = false
    window.webAccountApi.pullTracks()
      .then((remote) => {
        if (cancelled) return
        const baseline = readBaseline(remote)
        setLastRev(baseline.revision)
        setLastSnapshot(baseline.snapshot)
        setLastTime(baseline.time)
        setRemoteRev(remote.rev)
      })
      .catch(() => {
        // 失败不重试、不改变本地数据；只回查主进程的登录态，401 才会让入口变成「登录已失效」。
        if (!cancelled) refreshAccount()
      })
    return () => { cancelled = true }
  }, [account])

  if (account?.expired) {
    return (
      <div
        title="网页版登录已失效，请在设置里重新登录"
        className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-surface-container-high border border-error/30"
      >
        <span className="w-1.5 h-1.5 rounded-full flex-shrink-0 bg-error" />
        <span className="font-label text-[10px] uppercase tracking-widest text-error">网页登录已失效</span>
      </div>
    )
  }
  if (!account?.loggedIn) return null

  const localDirty = snapshotOf(tracks) !== lastSnapshot
  const cloudNewer = remoteRev !== null && remoteRev !== lastRev
  const busy = state === 'syncing' || !!confirm

  const settle = (next: SyncState, text: string): void => {
    window.clearTimeout(statusTimer.current)
    setState(next)
    setMessage(text)
    if (next === 'synced' || next === 'error') {
      statusTimer.current = window.setTimeout(() => {
        setState('idle')
        setMessage('')
      }, 3500)
    }
  }

  const remember = (remote: RemoteTracks, rev: number, nextTracks: AnimeTrack[]): void => {
    const now = Date.now()
    const snapshot = snapshotOf(nextTracks)
    localStorage.setItem(baselineKey(remote), JSON.stringify({ revision: rev, snapshot, time: now }))
    setLastRev(rev)
    setRemoteRev(rev)
    setLastSnapshot(snapshot)
    setLastTime(now)
  }

  const openConfirm = async (direction: Direction): Promise<void> => {
    if (busy) return
    settle('syncing', '读取网页版…')
    try {
      const result = await window.webAccountApi.pullTracks()
      const remote = { rev: result.rev, accountId: result.accountId, origin: result.origin, tracks: fromWebSyncTracks(result.data, result) }
      const baseline = direction === 'push' ? readBaseline(remote) : { revision: lastRev, snapshot: lastSnapshot, time: lastTime }
      const local = animeTrackStore.list()
      const changes = direction === 'push' ? webTrackChanges(local, remote.tracks, baseline.snapshot, remote.rev === baseline.revision) : undefined
      setLastRev(baseline.revision)
      setLastSnapshot(baseline.snapshot)
      setLastTime(baseline.time)
      setRemoteRev(result.rev)
      setConfirm({ direction, remote, forceArmed: false, localSnapshot: snapshotOf(local), changes })
      setState('idle')
      setMessage('')
    } catch (error: unknown) {
      settle('error', ipcErrMsg(error, '读取网页版失败'))
      refreshAccount()
    }
  }

  const executePush = async (): Promise<void> => {
    if (!confirm?.changes) return
    const { remote, changes, localSnapshot } = confirm
    const local = animeTrackStore.list()
    setConfirm(null)
    settle('syncing', '上传到网页版…')
    try {
      if (snapshotOf(local) !== localSnapshot) throw new Error('本地追番已变化，请重新确认上传')
      const result = await window.webAccountApi.pushTracks({
        accountId: remote.accountId,
        baseRev: remote.rev,
        ...changes,
      })
      if (!result.ok) {
        setRemoteRev(result.rev)
        settle('error', result.error)
        return
      }
      remember(remote, result.rev, local)
      settle('synced', '网页版上传成功')
    } catch (error: unknown) {
      settle('error', ipcErrMsg(error, '上传网页版失败'))
      refreshAccount()
    }
  }

  const executePull = async (): Promise<void> => {
    if (!confirm) return
    const remote = confirm.remote
    setConfirm(null)
    settle('syncing', '应用网页版数据…')
    try {
      const active = await window.webAccountApi.status()
      if (!active.loggedIn || accountScope(active) !== accountScope(remote)) throw new Error('同步账号已变化，请重新读取网页版')
      const local = animeTrackStore.list()
      if (snapshotOf(local) !== confirm.localSnapshot) throw new Error('本地追番已变化，请重新确认拉取')
      animeTrackStore.replaceAll(keepLocalBindings(remote.tracks, local))
      // 快照记网页那份：本机多出来的绑定显示为「本地未上传」，提醒用户传上去给另一台电脑。
      remember(remote, remote.rev, remote.tracks)
      settle('synced', '网页版拉取成功')
    } catch (error: unknown) {
      settle('error', ipcErrMsg(error, '应用网页版数据失败'))
    }
  }

  const statusText =
    state !== 'idle' ? message :
    localDirty && cloudNewer ? '两端都有变化' :
    cloudNewer ? '网页版有更新' :
    localDirty ? '本地未上传' :
    lastTime ? '已同步' : `已登录 ${account.username}`

  const statusClass =
    state === 'error' || (localDirty && cloudNewer) ? 'text-error' :
    state === 'synced' || cloudNewer ? 'text-secondary' :
    localDirty ? 'text-tertiary' :
    'text-on-surface-variant/50'

  return (
    <>
      <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-surface-container-high border border-outline-variant/15">
        {state === 'syncing' ? (
          <span className="material-symbols-outlined text-primary animate-spin" style={{ fontSize: 13 }}>progress_activity</span>
        ) : (
          <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
            state === 'error' || (localDirty && cloudNewer) ? 'bg-error' :
            state === 'synced' || cloudNewer ? 'bg-secondary' :
            localDirty ? 'bg-tertiary' : 'bg-outline/40'
          }`} />
        )}
        <span className={`font-label text-[10px] uppercase tracking-widest ${statusClass}`}>{statusText}</span>
        <div className="flex items-center gap-0.5 ml-0.5 border-l border-outline-variant/20 pl-1">
          <button
            type="button"
            onClick={() => void openConfirm('push')}
            disabled={busy}
            title="上传追番到番外小站网页版"
            className="p-1 rounded text-on-surface-variant/50 hover:text-primary hover:bg-primary/10 transition-colors disabled:opacity-30"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 13 }}>cloud_upload</span>
          </button>
          <button
            type="button"
            onClick={() => void openConfirm('pull')}
            disabled={busy}
            title="从番外小站网页版拉取追番"
            className="p-1 rounded text-on-surface-variant/50 hover:text-secondary hover:bg-secondary/10 transition-colors disabled:opacity-30"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 13 }}>cloud_download</span>
          </button>
        </div>
      </div>

      {confirm && (
        <WebSyncConfirmModal
          state={confirm}
          localTracks={tracks}
          localDirty={localDirty}
          lastRev={lastRev}
          setState={setConfirm}
          onPush={executePush}
          onPull={() => void executePull()}
        />
      )}
    </>
  )
}

function WebSyncConfirmModal({
  state,
  localTracks,
  localDirty,
  lastRev,
  setState,
  onPush,
  onPull,
}: {
  state: ConfirmState
  localTracks: AnimeTrack[]
  localDirty: boolean
  lastRev: number
  setState: React.Dispatch<React.SetStateAction<ConfirmState | null>>
  onPush: () => void
  onPull: () => void
}): JSX.Element {
  const push = state.direction === 'push'
  const hasConflict = push ? state.remote.rev !== lastRev : localDirty

  const confirmAction = (): void => {
    if (hasConflict && !state.forceArmed) {
      setState({ ...state, forceArmed: true })
      return
    }
    if (push) void onPush()
    else onPull()
  }

  return (
    <ModalShell onBackdrop={() => setState(null)}>
      <div className="flex items-center gap-4 px-7 pt-6 pb-5 border-b border-outline-variant/10">
        <div className={`w-11 h-11 rounded-xl border flex items-center justify-center ${
          push ? 'bg-primary/15 border-primary/25 text-primary' : 'bg-secondary/15 border-secondary/25 text-secondary'
        }`}>
          <span className="material-symbols-outlined text-[22px]">{push ? 'cloud_upload' : 'cloud_download'}</span>
        </div>
        <div>
          <h3 className="text-base font-black tracking-tight">{push ? '上传到网页版' : '从网页版拉取'}</h3>
          <p className="text-[11px] text-on-surface-variant/60 mt-0.5 font-label">
            {push ? '上传本机改动，保留只在网页版的追番' : '本地列表将按下方网页版条目覆盖'}
          </p>
        </div>
      </div>

      <div className="px-7 py-5 space-y-3">
        {hasConflict && (
          <div className="rounded-xl border border-error/40 bg-error/[0.08] px-4 py-3 flex items-start gap-2.5">
            <span className="material-symbols-outlined text-error text-[18px] mt-px">warning</span>
            <div>
              <p className="text-xs font-bold text-error">
                {push ? '网页版有尚未拉取的改动' : '本地有尚未上传的改动'}
              </p>
              <p className="text-[11px] text-error/85 mt-0.5 font-label leading-relaxed">
                {push
                  ? '可以先拉取核对，也可以继续上传本机改过的内容'
                  : '继续拉取会覆盖当前本地修改，建议先上传'}
              </p>
            </div>
          </div>
        )}

        {!!state.changes?.deletedIds.length && <p className="text-xs text-error">将同步删除 {state.changes.deletedIds.length} 条已在本机删除的追番</p>}

        <div className="rounded-xl border border-outline-variant/15 bg-surface-container px-4 py-4 grid grid-cols-[1fr_auto_1fr] gap-3 items-center">
          <div>
            <p className="font-label text-[10px] uppercase tracking-widest text-on-surface-variant/50">本地</p>
            <TrackCounts tracks={localTracks} />
            <p className="text-[10px] text-on-surface-variant/50 mt-1">rev={lastRev}</p>
          </div>
          <span className={`material-symbols-outlined ${push ? 'text-primary' : 'text-secondary'}`}>
            {push ? 'arrow_forward' : 'arrow_back'}
          </span>
          <div>
            <p className="font-label text-[10px] uppercase tracking-widest text-on-surface-variant/50">网页版</p>
            <TrackCounts tracks={state.remote.tracks} />
            <p className="text-[10px] text-on-surface-variant/50 mt-1">rev={state.remote.rev}</p>
          </div>
        </div>
      </div>

      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <button
          type="button"
          onClick={() => setState(null)}
          className="flex-1 py-3 rounded-xl border border-outline-variant/20 text-sm font-label text-on-surface-variant hover:bg-surface-container-high transition-colors"
        >
          取消
        </button>
        <button
          type="button"
          onClick={confirmAction}
          className={`flex-1 py-3 rounded-xl border text-sm font-bold transition-colors ${
            hasConflict
              ? 'border-error/50 bg-error/15 text-error hover:bg-error/25'
              : push
                ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/20'
                : 'border-secondary/40 bg-secondary/10 text-secondary hover:bg-secondary/20'
          }`}
        >
          {hasConflict
            ? push ? state.forceArmed ? '确认上传本机改动' : '继续上传' : state.forceArmed ? '再次确认拉取' : '继续拉取'
            : push ? '确认上传' : '确认拉取'}
        </button>
      </div>
    </ModalShell>
  )
}

function TrackCounts({ tracks }: { tracks: AnimeTrack[] }): JSX.Element {
  const counts = { anime: 0, manga: 0, novel: 0, other: 0 }
  for (const track of tracks) counts[track.subjectType]++
  const additional = [
    counts.manga ? `漫画 ${counts.manga} 部` : '',
    counts.novel ? `小说 ${counts.novel} 部` : '',
    counts.other ? `其他 ${counts.other} 条` : '',
  ].filter(Boolean)

  return (
    <div className="mt-1">
      <p className="text-sm font-mono">动画 {counts.anime} 部</p>
      {additional.length > 0 && (
        <>
          <p className="text-xs font-mono text-on-surface-variant mt-1">{additional.join(' · ')}</p>
          <p className="text-xs text-on-surface-variant mt-1">合计 {tracks.length} 条</p>
        </>
      )}
    </div>
  )
}
