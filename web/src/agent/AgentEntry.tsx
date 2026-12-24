import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Ic } from '../SketchIcon'
import { validAnime, type AnimeContext } from './model'
import { AGENT_CONTEXT_EVENT, AGENT_OPEN_EVENT } from './navigation'
import { useViewport } from './viewport'
import './agent-launcher.css'

const AgentHost = lazy(async () => ({ default: (await import('./AgentHost')).AgentHost }))

const INTRO_KEY = 'agent-intro-seen'
function introSeen(): boolean {
  try { return localStorage.getItem(INTRO_KEY) === '1' } catch { return true }
}
function markIntroSeen(): void {
  try { localStorage.setItem(INTRO_KEY, '1') } catch { /* 存不下就只在本次页面里收起 */ }
}

export function AgentEntry({ userId, enabled, onLogin }: { userId: number | null | undefined; enabled: boolean; onLogin: () => void }): JSX.Element | null {
  const viewport = useViewport()
  const [mounted, setMounted] = useState(false)
  const [hostReady, setHostReady] = useState(false)
  const [seedOpen, setSeedOpen] = useState(false)
  const [seedAnime, setSeedAnime] = useState<AnimeContext | null>(null)
  const [introOpen, setIntroOpen] = useState(() => !introSeen())
  const hostMountedRef = useRef(false)

  useLayoutEffect(() => {
    if (hostReady || !enabled || userId === undefined) return
    document.documentElement.dataset.agentDevice = viewport.phone ? 'phone' : 'wide'
    return () => {
      if (!hostMountedRef.current) delete document.documentElement.dataset.agentDevice
    }
  }, [hostReady, enabled, userId, viewport.phone])

  useEffect(() => {
    if (hostReady) return
    const onOpen = (): void => {
      if (!enabled || userId === undefined) return
      setSeedOpen(true)
      setMounted(true)
    }
    const onContext = (event: Event): void => {
      const value = (event as CustomEvent<unknown>).detail
      if (!validAnime(value) || viewport.phone || !enabled || userId === undefined) return
      setSeedAnime(value)
      setSeedOpen(true)
      setMounted(true)
    }
    window.addEventListener(AGENT_OPEN_EVENT, onOpen)
    window.addEventListener(AGENT_CONTEXT_EVENT, onContext)
    return () => {
      window.removeEventListener(AGENT_OPEN_EVENT, onOpen)
      window.removeEventListener(AGENT_CONTEXT_EVENT, onContext)
    }
  }, [hostReady, enabled, userId, viewport.phone])

  useEffect(() => {
    if (mounted || !enabled || typeof userId !== 'number') return
    const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }
    if (typeof w.requestIdleCallback === 'function') {
      const id = w.requestIdleCallback(() => setMounted(true), { timeout: 2500 })
      return () => w.cancelIdleCallback?.(id)
    }
    const timer = window.setTimeout(() => setMounted(true), 1500)
    return () => window.clearTimeout(timer)
  }, [mounted, enabled, userId])

  if (!enabled || userId === undefined) return null

  const style = {
    '--agent-left': `${viewport.left}px`,
    '--agent-top': `${viewport.top}px`,
    '--agent-width': `${viewport.width}px`,
    '--agent-height': `${viewport.height}px`,
    '--agent-launch-left': `${viewport.launcherLeft}px`,
    '--agent-launch-top': `${viewport.launcherTop}px`,
  } as CSSProperties

  const launcher = createPortal(
    <div className="agent-layer" data-short={viewport.short} data-open={false} data-phone={viewport.phone} style={style}>
      {introOpen && (
        <div className="agent-intro" role="note">
          <p>找番、看点评、找能看的片源，都可以问我</p>
          <button type="button" className="agent-icon" aria-label="知道了" onClick={() => { markIntroSeen(); setIntroOpen(false) }}>
            <Ic name="x" cls="ic ic-sm" />
          </button>
        </div>
      )}
      <button
        type="button"
        className="agent-launcher"
        onClick={() => {
          if (introOpen) { markIntroSeen(); setIntroOpen(false) }
          setSeedOpen(true)
          setMounted(true)
        }}
        aria-haspopup="dialog"
        aria-expanded={false}
        aria-controls="agent-window"
        aria-label="打开纱雾助手"
      >
        <span className="agent-avatar" aria-hidden="true" />
        <span className="agent-launch-tag" aria-hidden="true">问纱雾</span>
      </button>
    </div>,
    document.body,
  )

  if (!mounted) return launcher
  return (
    <Suspense fallback={launcher}>
      <AgentHost
        enabled={enabled}
        userId={userId}
        onLogin={onLogin}
        initialOpen={seedOpen}
        initialAnime={seedAnime}
        onMounted={() => {
          hostMountedRef.current = true
          setHostReady(true)
        }}
      />
    </Suspense>
  )
}
