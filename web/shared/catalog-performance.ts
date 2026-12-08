export const PRESSURE_STATES = ['unsupported', 'no-sample', 'nominal', 'fair', 'serious', 'critical'] as const
export type PressureState = typeof PRESSURE_STATES[number]

export interface CatalogSample {
  elapsedMs: number
  scrollPx: number
  coversLoaded: number
  maxFrameGapMs: number
  longTasks: number | null
  cpuPressure: PressureState
  thermalPressure: PressureState
}

export interface CatalogPerformance {
  viewport: [number, number]
  samples: CatalogSample[]
}

export function parseCatalogPerformance(raw: unknown): CatalogPerformance | null {
  if (!raw || typeof raw !== 'object' || !('viewport' in raw) || !('samples' in raw)) return null
  const { viewport, samples } = raw
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1e8
  const state = (s: unknown): s is PressureState => PRESSURE_STATES.some(value => value === s)
  if (!Array.isArray(viewport) || viewport.length !== 2 || !viewport.every(count)
    || !Array.isArray(samples) || !samples.length || samples.length > 6) return null
  const clean: CatalogSample[] = []
  for (const row of samples) {
    if (!row || typeof row !== 'object') return null
    const { elapsedMs, scrollPx, coversLoaded, maxFrameGapMs, longTasks, cpuPressure, thermalPressure } = row
    if (![elapsedMs, scrollPx, coversLoaded, maxFrameGapMs].every(count) || (longTasks !== null && !count(longTasks))
      || !state(cpuPressure) || !state(thermalPressure)) return null
    clean.push({ elapsedMs, scrollPx, coversLoaded, maxFrameGapMs, longTasks, cpuPressure, thermalPressure })
  }
  return { viewport: [viewport[0], viewport[1]], samples: clean }
}
