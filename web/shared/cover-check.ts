export interface CoverRow {
  uid: number
  bid: number
  name: string
  title: string
  source: string
  expected: boolean
  missing: boolean
  mime: string
  recordedMime?: string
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

export const coverIssue = {
  format: '格式与记录不符',
  content: '内容变化没有对应操作',
  returned: '移除后重新出现，没有对应操作',
  absent: '记录消失，没有对应操作',
  orphan: '孤立文件，已无本地引用',
  residual: '移除后文件仍在',
  link: '个人封面关联不符',
  noMime: '缺少图片格式',
} as const

export const formatName = (mime: string) =>
  mime === 'image/webp' ? 'WebP' : mime.startsWith('image/') ? mime.slice(6).toUpperCase() : mime || '未识别'

export const coverActions = ['format', 'adopt', 'upload', 'import', 'reset', 'discard', 'confirm-removed'] as const
export type CoverAction = (typeof coverActions)[number]

export interface CoverReview {
  kind: 'catalog' | 'shared' | 'personal'
  revision: string
  verified?: number
  actions: CoverAction[]
  recordedMime: string
  actualMime: string
  host?: string
  note?: string
  recheck?: boolean
  extraFile?: boolean
}

export interface CoverDetail {
  review: CoverReview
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
