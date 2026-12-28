import { useEffect, useRef, useState } from 'react'
import { coverUrl } from './api'
import { Spinner } from './SketchIcon'

type Role = 'edit' | 'card' | 'preview' | 'fan'
type Props = { raw: string; id: number; scope: string; role: Role; title?: string; trigger?: (content: JSX.Element) => JSX.Element; disabled?: boolean }
type Variant = {
  url: string
  blob?: string
  bytes?: number
  job?: Promise<void>
  failed?: boolean
  stopped?: boolean
  offline?: boolean
  resumed?: boolean
  reload?: boolean
  previewTried?: boolean
}
type ViewMeta = { role: Role; el: HTMLElement | null }
type Entry = { variants: Variant[]; listeners: Set<() => void>; views: Map<() => void, ViewMeta>; controller: AbortController; failed: boolean }
const entries = new Map<string, Entry>()
const reports = new Set<string>()
let windowStart = Date.now()
let repairs = 0
const waiting: (() => void)[] = []

const MAX_NORMAL_CONCURRENT = 6
let normalRunning = 0
let flushScheduled = false
interface NormalWaiter {
  score: () => number
  wake: (acquired: boolean) => void
  signal: AbortSignal
  onAbort: () => void
}
const normalWaiting: NormalWaiter[] = []

function rolePriority(meta: ViewMeta): number {
  if (meta.role === 'preview' || meta.role === 'edit') return -1_000_000
  if (meta.role === 'fan') return 1_000_000
  const el = meta.el
  if (!el || !el.isConnected) return 50_000
  const rect = el.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return 50_000
  const vh = window.innerHeight || 900
  if (rect.bottom > 0 && rect.top < vh) return Math.max(0, Math.round(rect.top))
  if (rect.top >= vh) return 10_000 + Math.round(rect.top - vh)
  return 20_000 + Math.round(-rect.bottom)
}

const observedCards = new Map<Element, () => void>()
let cardObserver: IntersectionObserver | undefined

function getCardObserver(): IntersectionObserver {
  cardObserver ??= new IntersectionObserver((rows) => {
    for (const row of rows) {
      if (!row.isIntersecting) continue
      const trigger = observedCards.get(row.target)
      if (!trigger) continue
      observedCards.delete(row.target)
      cardObserver?.unobserve(row.target)
      trigger()
    }
  }, { rootMargin: '400px' })
  return cardObserver
}

function nearViewport(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  const vh = window.innerHeight || 900
  const vw = window.innerWidth || 1440
  return rect.bottom > -400 && rect.top < vh + 400 && rect.right > 0 && rect.left < vw
}

function entryPriority(entry: Entry, fallbackRole: Role): number {
  if (!entry.views.size) return fallbackRole === 'preview' || fallbackRole === 'edit' ? -1_000_000 : 900_000
  let best = Infinity
  for (const meta of entry.views.values()) {
    const score = rolePriority(meta)
    if (score < best) best = score
  }
  return best
}

function flushNormal(): void {
  flushScheduled = false
  while (normalRunning < MAX_NORMAL_CONCURRENT && normalWaiting.length > 0) {
    let bestIdx = -1
    let bestScore = Infinity
    for (let i = 0; i < normalWaiting.length; i++) {
      const item = normalWaiting[i]
      if (item.signal.aborted) {
        normalWaiting.splice(i, 1)
        i--
        item.signal.removeEventListener('abort', item.onAbort)
        item.wake(false)
        continue
      }
      const s = item.score()
      if (s < bestScore) { bestScore = s; bestIdx = i }
    }
    if (bestIdx === -1) break
    const next = normalWaiting.splice(bestIdx, 1)[0]
    next.signal.removeEventListener('abort', next.onAbort)
    normalRunning++
    next.wake(true)
  }
}

function scheduleNormalFlush(): void {
  if (flushScheduled) return
  flushScheduled = true
  queueMicrotask(flushNormal)
}

function acquireNormal(signal: AbortSignal, score: () => number): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      const idx = normalWaiting.indexOf(waiter)
      if (idx !== -1) normalWaiting.splice(idx, 1)
      resolve(false)
    }
    const waiter: NormalWaiter = { score, wake: resolve, signal, onAbort }
    signal.addEventListener('abort', onAbort, { once: true })
    normalWaiting.push(waiter)
    scheduleNormalFlush()
  })
}

function releaseNormal(): void {
  normalRunning--
  flushNormal()
}

function report(props: Props, stage: string, status: number, cache: string, recovered: boolean) {
  const source = props.raw.includes('/cover-file') ? 'file' : 'bgm'
  const event = [source, props.id, props.role, stage, status, cache, Number(recovered)].join(':')
  if (Date.now() - windowStart > 60_000) { reports.clear(); windowStart = Date.now() }
  if (reports.size >= 6 || reports.has(event)) return
  reports.add(event)
  const send = () => void fetch('/api/catalog/performance', {
    method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cover: event }),
  }).catch(() => undefined)
  if (navigator.onLine) send()
  else window.addEventListener('online', send, { once: true })
}

function notify(entry: Entry) {
  for (const update of entry.listeners) update()
}

async function request(entry: Entry, variant: Variant, props: Props, repair: boolean, reload = false) {
  const signal = entry.controller.signal
  let normalAcquired = false
  let repairAcquired = false
  if (repair) {
    if (repairs >= 2) await new Promise<void>(resolve => waiting.push(resolve))
    repairs++
    repairAcquired = true
  } else {
    normalAcquired = await acquireNormal(signal, () => entryPriority(entry, props.role))
    if (!normalAcquired) return
  }
  const deadline = new AbortController()
  const cancel = () => deadline.abort()
  signal.addEventListener('abort', cancel, { once: true })
  const timer = window.setTimeout(cancel, 25000)
  let status = 0, cache = 'unknown', stage = 'transport'
  try {
    if (signal.aborted) return
    const headers: Record<string, string> = {
      Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8',
    }
    if (reload) headers['X-Cover-Repair'] = '1'
    const preview = props.role === 'preview' && variant.url.startsWith('/api/cover/pic/')
    const res = await fetch(preview ? variant.url + '?preview=1' : variant.url, {
      signal: deadline.signal,
      redirect: 'error', cache: reload ? 'reload' : 'default',
      headers,
    })
    status = res.status
    cache = res.headers.get('X-Cover-Cache') === 'hit' ? 'sw' : reload ? 'reload' : 'unknown'
    if (status !== 200) {
      stage = 'http'
      variant.stopped = !(status === 404 && variant.url.startsWith('/api/cover/'))
      await res.body?.cancel()
      throw new Error(stage)
    }
    const bytes = await res.blob()
    if (cache === 'unknown') {
      const timings = performance.getEntriesByName(res.url)
      const timing = timings[timings.length - 1] as PerformanceResourceTiming | undefined
      if (timing?.transferSize) cache = 'network'
      else if (timing?.decodedBodySize && !timing.workerStart) cache = 'http'
    }
    stage = 'decode'
    const url = URL.createObjectURL(bytes)
    const image = new Image()
    image.src = url
    try {
      if (image.decode) await image.decode()
      else await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve()
        image.onerror = reject
      })
      if (!image.naturalWidth || signal.aborted) throw new Error(stage)
    } catch (error) { URL.revokeObjectURL(url); throw error }
    variant.bytes = bytes.size
    variant.blob = url
    if (entry.failed) report(props, 'decoded', status, cache, true)
  } catch {
    if (signal.aborted) return
    entry.failed = true
    variant.offline = !variant.stopped && !navigator.onLine && !variant.resumed
    variant.reload = stage === 'decode' && (cache !== 'network' || entry.variants.length === 1)
    variant.failed = true
    report(props, variant.offline ? 'offline' : stage, status, cache, false)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    if (repairAcquired) { repairs--; waiting.shift()?.() }
    if (normalAcquired) releaseNormal()
  }
}

function load(entry: Entry, v: Variant, props: Props, fallback = false): Promise<void> {
  if (v.job) return v.job
  if (v.blob || v.failed || entry.controller.signal.aborted) return Promise.resolve()
  v.job = (async () => {
    await request(entry, v, props, fallback || !!v.resumed)
    // 只有同一地址无可替代，或需要修复旧缓存时才重新取这一个键
    if (v.failed && !v.offline && !v.stopped && !v.resumed && v.reload && !entry.controller.signal.aborted) {
      v.failed = false
      notify(entry)
      await request(entry, v, props, true, true)
    }
  })().finally(() => { v.job = undefined; notify(entry) })
  return v.job
}

async function start(entry: Entry, props: Props) {
  const primary = entry.variants[props.role === 'preview' ? 1 : 0] ?? entry.variants[0]
  const other = entry.variants.find(v => v !== primary)
  // 同址的手动封面在自动恢复耗尽后，仍允许用户第一次打开预览；权限和 HTTP 停手状态不重置
  if (props.role === 'preview' && !other && !primary.previewTried) {
    primary.previewTried = true
    if (!primary.job && !primary.stopped && !primary.offline) primary.failed = false
  }
  await load(entry, primary, props)
  if (primary.failed && !primary.stopped && !primary.offline && other && entry.listeners.size && !entry.controller.signal.aborted) {
    if (other.blob) report(props, 'decoded', 200, 'memory', true)
    else await load(entry, other, props, true)
  }
  notify(entry)
}

function trim() {
  let bytes = 0
  for (const entry of entries.values()) for (const v of entry.variants) bytes += v.bytes ?? 0
  for (const [key, entry] of entries) {
    if (entry.listeners.size) continue
    if (entries.size <= 240 && bytes <= 32 * 1024 * 1024) break
    entry.controller.abort()
    for (const v of entry.variants) if (v.blob) {
      bytes -= v.bytes ?? 0
      URL.revokeObjectURL(v.blob)
    }
    entries.delete(key)
  }
}

export function CatalogCover(props: Props) {
  const key = JSON.stringify([props.scope, coverUrl(props.raw, props.id)])
  return <CoverView key={props.id + key} {...props} resource={key} />
}

function CoverView(props: Props & { resource: string }) {
  const { role, raw, resource, title } = props
  const root = useRef<HTMLSpanElement>(null)
  const retry = useRef<() => void>()
  const [view, setView] = useState<{ src?: string; error?: boolean; recovering?: boolean; offline?: boolean }>({})
  useEffect(() => {
    const url = coverUrl(raw, props.id)
    if (!url.startsWith('/api/')) { setView({ error: true }); return }
    let disposed = false
    let release: (() => void) | undefined
    const begin = () => {
      if (disposed || release) return
      const original = url.replace(/^\/api\/cover\/r\/\d{2,4}\/(?=pic\/cover\/l\/)/, '/api/cover/')
      const entry: Entry = entries.get(resource) ?? {
        variants: [...new Set([url, original])].map(url => ({ url })),
        listeners: new Set(), views: new Map(), controller: new AbortController(), failed: false,
      }
      entries.delete(resource)
      entries.set(resource, entry)
      const primary = entry.variants[role === 'preview' ? 1 : 0] ?? entry.variants[0]
      const update = () => {
        const src = primary.blob ?? entry.variants.find(v => v.blob)?.blob
        const offline = entry.variants.some(v => v.offline)
        const error = !src && !offline && !primary.job && primary.failed &&
          (primary.stopped || entry.variants.every(v => v.failed && !v.job))
        setView({ src, error, offline, recovering: entry.failed && !error })
      }
      retry.current = () => {
        if (entry.controller.signal.aborted || entry.variants.some(v => v.job)) return
        primary.failed = primary.stopped = primary.offline = false
        // 用户主动重试只取一次，不重置自动恢复预算
        primary.job = request(entry, primary, props, true, true).finally(() => {
          primary.job = undefined
          if (primary.failed && !primary.offline) primary.stopped = true
          notify(entry)
        })
        notify(entry)
      }
      const online = () => {
        for (const v of entry.variants) if (v.offline) {
          v.offline = v.failed = false
          v.resumed = true
          void load(entry, v, props).then(() => start(entry, props))
          notify(entry)
        }
      }
      entry.listeners.add(update)
      entry.views.set(update, { role, el: root.current })
      window.addEventListener('online', online)
      if (navigator.onLine) online()
      update()
      void start(entry, props)
      trim()
      release = () => {
        retry.current = undefined
        window.removeEventListener('online', online)
        entry.listeners.delete(update)
        entry.views.delete(update)
        queueMicrotask(() => {
          if (entry.listeners.size || entries.get(resource) !== entry) return
          if (entry.variants.some(v => v.job) || url.startsWith('/api/catalog/') && entry.variants.some(v => v.blob)) {
            entry.controller.abort()
            entries.delete(resource)
            for (const v of entry.variants) if (v.blob) URL.revokeObjectURL(v.blob)
          } else trim()
        })
      }
    }
    const target = root.current
    if (role === 'fan') {
      const raf = requestAnimationFrame(() => begin())
      return () => { disposed = true; cancelAnimationFrame(raf); release?.() }
    }
    if (role !== 'card' || !window.IntersectionObserver || !target || nearViewport(target)) {
      begin()
      return () => release?.()
    }
    const observer = getCardObserver()
    observedCards.set(target, begin)
    observer.observe(target)
    return () => {
      disposed = true
      observedCards.delete(target)
      observer.unobserve(target)
      release?.()
    }
  }, [resource, role])
  if (role === 'fan') return <img src={view.src} alt="" style={{ visibility: view.src ? 'visible' : 'hidden' }} draggable={false} />
  if (role === 'preview') return view.src ? <img src={view.src} alt={title} /> : view.error
    ? <p className="catalog-cover-message" role="alert">封面加载失败</p>
    : <div className="catalog-cover-message" role="status"><Spinner size={24} />正在加载封面…</div>
  const edit = role === 'edit'
  const body = view.src
    ? <img className={edit ? 'dlg-cover' : 'cover-img'} data-catalog-cover={edit ? undefined : raw} src={view.src} alt="" draggable={false} />
    : view.error ? <>
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 11V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8M3 17l5-5 4 4 4-5" />
        <circle cx="8" cy="8" r="1.4" /><path d="M19 15v3m0 3h.01" />
      </svg>
      <span>{edit ? '加载失败' : '封面加载失败'}</span>
    </> : view.recovering ? <>
      {!view.offline && <Spinner size={20} />}
      {view.offline ? '等待联网' : '正在恢复'}
    </> : null
  const state = view.src ? 'ready' : view.error ? 'failed' : view.recovering ? 'recovering' : 'loading'
  const content = <span ref={root} className={edit ? 'dlg-cover catalog-art' : 'catalog-art'} data-state={state} aria-busy={state === 'loading'}>{body}</span>
  return <>
    {props.trigger ? props.trigger(content) : content}
    {view.error && retry.current && <button type="button" className="catalog-art-retry" aria-label="重新加载封面"
      disabled={props.disabled} onClick={() => retry.current?.()}>重试</button>}
  </>
}
