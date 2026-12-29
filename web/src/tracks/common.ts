// 追番页拆分后跨文件共用的小常量 / 纯函数。组件、样式语义都不在这儿。
import { coverImageProps, type Track, type TrackStatus } from '../api'
import { toast } from '../Toast'

export const SHORT_DAY: Record<number, string> = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '日' }

export const STATUS_META: { key: TrackStatus; label: string }[] = [
  { key: 'watching', label: '在看' },
  { key: 'plan', label: '想看' },
  { key: 'considering', label: '观望' },
  { key: 'done', label: '看完' },
]
// 状态分段的展示顺序（想看 → 观望 → 在看 → 看完）与印章配色（银 / 薰衣草 / 青 / 金）
export const SEG_ORDER: TrackStatus[] = ['plan', 'considering', 'watching', 'done']
export const SEG_CLS: Record<TrackStatus, string> = { plan: 'wish', considering: 'watch', watching: 'doing', done: 'done' }
export const STAMP_CLS: Record<TrackStatus, string> = { plan: 'st-silver', considering: 'st-lav', watching: 'st-teal', done: 'st-gold' }

export const allTagsOf = (t: Track): string[] => [...t.bgmTags, ...t.userTags]

export function trackCoverImageProps(t: Pick<Track, 'bgmId' | 'cover' | 'publicCover' | 'coverRevision'>, ownerId: number | undefined): ReturnType<typeof coverImageProps> {
  const image = coverImageProps(t.cover || t.publicCover || '', t.bgmId)
  if (image.src !== '/api/tracks/' + t.bgmId + '/cover-file') return image
  if (ownerId == null || !Number.isSafeInteger(ownerId) || ownerId <= 0) return { src: '' }
  // 旧固定地址可能仍在浏览器缓存，展示地址区分账号与封面版本，原始同步路径保持不变
  const revision = /^[a-f0-9]{32}$/.test(t.coverRevision ?? '') ? t.coverRevision : 'legacy'
  return { ...image, src: image.src + '?v=' + ownerId + '-' + revision }
}

// 卡片只看正篇；曾经看到 SP 的位置仍留在原记录，打开卡片或神回弹窗都不应回写它
export function mainStoryTrack(t: Track): Track {
  if (!t.episodeLayout) return t
  const { episodeLayout, ...rest } = t
  return t.episodeTotalManual ? rest : { ...rest, episode: Math.min(t.episode, episodeLayout.main), totalEpisodes: episodeLayout.main }
}

// 与 server/tracks.ts 的 USER_TAG_MAX_COUNT 对齐。前端先拦一道：不拦的话乐观更新会先
// 贴上第 13 个标签、再被后端 400 回滚，用户看到的是「贴上了又消失」。
export const USER_TAG_MAX = 12
/** 超限时的统一反馈：走便签 Toast（红字警示条离标签输入太远，看不见） */
export function tagLimitToast(): void {
  toast(`这部番的自定义标签已经贴满 ${USER_TAG_MAX} 个啦，先撕掉一张再贴吧`, { err: true })
}

// 卡片上的计数就是当前要看的那一集:显示 N 就播 N,还没开始(0)则从第 1 集起。
// 同时夹到总集数上限,避免异常同步数据生成不存在的集数链接。
export function watchEp(t: Track): number {
  const n = t.totalEpisodes != null ? Math.min(t.totalEpisodes, t.episode) : t.episode
  return Math.max(1, n)
}

export function nextWatchEpisode(t: Pick<Track, 'status' | 'episode' | 'totalEpisodes'>): number | null {
  if (t.status !== 'watching' || t.episode <= 0 || t.totalEpisodes == null || t.episode >= t.totalEpisodes) return null
  return t.episode + 1
}

// 源站条目可能是几部番的合集，卡片集数要加上这部番在合集里的起点；老缓存里没有偏移按 0 算
export function sourceEp(ep: number, binding: { epOffset?: number } | undefined): number {
  return ep + (binding?.epOffset ?? 0)
}

// 同一源站条目已被追番里的另一部绑过时，新绑的这部默认接在它后面（取已知最远的结尾）
export function suggestEpOffset(
  bindings: Record<number, { id: string; epOffset?: number; episodes?: number | null }>,
  bgmId: number,
  sourceId: string,
): number {
  let offset = 0
  for (const [key, b] of Object.entries(bindings)) {
    if (Number(key) === bgmId || b.id !== sourceId || !b.episodes) continue
    offset = Math.max(offset, (b.epOffset ?? 0) + b.episodes)
  }
  return offset
}
