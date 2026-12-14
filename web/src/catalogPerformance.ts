import { PRESSURE_STATES, type CatalogPerformance, type CatalogSample, type PressureState } from '../shared/catalog-performance'

type Source = 'cpu' | 'thermals'
interface PressureObserverLike {
  observe(source: Source): Promise<void>
  disconnect(): void
}
type PressureConstructor = new (callback: (records: { source: Source; state: PressureState }[]) => void) => PressureObserverLike

export function startCatalogPerformance(): () => void {
  const url = new URL(location.href)
  url.searchParams.delete('catalogPerf')
  history.replaceState(history.state, '', url)
  const report: CatalogPerformance = { viewport: [innerWidth, innerHeight], samples: [] }
  const pressure: Record<Source, PressureState> = { cpu: 'unsupported', thermals: 'unsupported' }
  const Pressure = (window as Window & { PressureObserver?: PressureConstructor }).PressureObserver
  const observer = Pressure && new Pressure(records => {
    for (const { source, state } of records) if (PRESSURE_STATES.includes(state)) pressure[source] = state
  })
  if (observer) for (const source of ['cpu', 'thermals'] as const) {
    pressure[source] = 'no-sample'
    void Promise.resolve().then(() => observer.observe(source)).catch(() => { pressure[source] = 'unsupported' })
  }

  const timedTasks = typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')
  const empty = (): CatalogSample => ({
    elapsedMs: 0, scrollPx: 0, coversLoaded: 0, maxFrameGapMs: 0,
    longTasks: timedTasks ? 0 : null, cpuPressure: 'unsupported', thermalPressure: 'unsupported',
  })
  let row = empty(), start = performance.now(), lastY = scrollY, lastScroll = 0, raf = 0, previousFrame = 0, ended = false
  const tasks = timedTasks ? new PerformanceObserver(list => { row.longTasks! += list.getEntries().length }) : null
  tasks?.observe({ entryTypes: ['longtask'] })
  // 只在真实位移期间采帧；停手后的测量不能靠持续唤醒合成器来完成
  const frame = (now: number): void => {
    if (previousFrame) row.maxFrameGapMs = Math.max(row.maxFrameGapMs, Math.round(now - previousFrame))
    previousFrame = now
    if (now - lastScroll < 120) raf = requestAnimationFrame(frame)
    else { raf = 0; previousFrame = 0 }
  }
  const scroll = (): void => {
    row.scrollPx += Math.round(Math.abs(scrollY - lastY))
    lastY = scrollY
    lastScroll = performance.now()
    if (!raf) raf = requestAnimationFrame(frame)
  }
  const load = (event: Event): void => {
    if (event.target instanceof HTMLImageElement && event.target.dataset.catalogCover) row.coversLoaded++
  }
  const record = (): void => {
    if (tasks) row.longTasks! += tasks.takeRecords().length
    const now = performance.now()
    row.elapsedMs = Math.round(now - start)
    row.cpuPressure = pressure.cpu
    row.thermalPressure = pressure.thermals
    report.samples.push(row)
    row = empty()
    start = now
  }
  const finish = (): void => {
    if (ended) return
    ended = true
    clearInterval(timer)
    cancelAnimationFrame(raf)
    record()
    tasks?.disconnect()
    observer?.disconnect()
    window.removeEventListener('scroll', scroll)
    document.removeEventListener('load', load, true)
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('pagehide', finish)
    const body = JSON.stringify(report)
    if (!navigator.sendBeacon?.('/api/catalog/performance', new Blob([body], { type: 'application/json' }))) {
      void fetch('/api/catalog/performance', { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: true })
        .catch(error => console.warn('[catalog performance]', error))
    }
  }
  const visibility = (): void => { if (document.hidden) finish() }
  const timer = window.setInterval(() => {
    if (report.samples.length >= 5) finish()
    else record()
  }, 10_000)
  window.addEventListener('scroll', scroll, { passive: true })
  document.addEventListener('load', load, true)
  document.addEventListener('visibilitychange', visibility)
  window.addEventListener('pagehide', finish)
  return finish
}
