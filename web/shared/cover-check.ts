export interface CoverRow {
  uid: number
  bid: number
  name: string
  title: string
  source: string
  expected: boolean
  missing: boolean
  mime: string
  size: number
  dimensions: string
  issues: string[]
  change: string
  sha?: string
  trusted?: string
  trustedSize?: number
  found?: number
  changed?: number
  uploaded?: number
  absent?: boolean
  blob?: boolean
  stamp?: string
  verified?: number
  pending?: boolean
}
export interface CoverCounts {
  total: number
  healthy: number
  bad: number
  missing: number
  size: number
  previous?: number
  added: number
  replaced: number
  removed: number
  lost: number
}
export interface CoverStatus {
  live?: { catalog: number; shared: number; personal: number; users: number; pending: number; version: number }
  report?: {
    reused: number
    checked: number
    at: number
    global: CoverCounts
    personal: CoverCounts
    users: number
    legacy: number
  }
  progress?: { done: number; total: number }
  error?: string
}
export interface CoverPage {
  rows: CoverRow[]
  users: { uid: number; name: string; n: number; size: number; bad: number }[]
  more: boolean
}
export interface CoverDetail {
  source: string
  global: string
  tracked: boolean
  file: boolean
  globalFile: boolean
  preview: boolean
  globalPreview: boolean
  events: {
    at: number
    actor: number
    action: string
    sha: string | null
    old_sha: string | null
    size: number | null
    old_size: number | null
  }[]
}
