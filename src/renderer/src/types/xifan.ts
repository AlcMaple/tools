export interface XifanSearchResult {
  title: string
  cover: string
  episode: string
  year: string
  area: string
  watch_url: string
  detail_url: string
}

export interface XifanSource {
  idx: number
  name: string
  template: string | null
  ep1: string | null
  // 新站以番剧和线路 ID 定位，再由主进程逐集签发。
  epPage: string
  epLabels: string[]
  // 线路缺集时标签数组会留占位，播放器按实际集号选集。
  episodeNumbers: number[]
}

export interface XifanWatchInfo {
  title: string
  id: string
  total: number
  sources: XifanSource[]
  error?: string
}
