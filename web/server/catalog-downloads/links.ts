import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_DOWNLOAD_EPISODES, DOWNLOAD_KINDS, cloudDownload, downloadCode, fileDownloadUrl, httpsDownloadUrl, infoHash, type DownloadLink, type EpisodeDownloadPlan, type ManualDownloads } from '../../shared/catalog-downloads'
import { changedEpisodes, recordAdminAction } from '../admin-audit'
import { commitCatalogFile } from '../catalog-file'
import { dataDir } from '../data-dir'

export const httpsLink = httpsDownloadUrl

export class DownloadEditError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) { super(message) }
}

const directory = join(dataDir, 'catalog-downloads')
const fileOf = (id: number): string => join(directory, `${id}.json`)
export function readManual(id: number): ManualDownloads {
  try { return JSON.parse(readFileSync(fileOf(id), 'utf8')) as ManualDownloads }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: '', links: [] }
    throw error
  }
}

function parseLink(input: unknown, eps: number): DownloadLink {
  if (!input || typeof input !== 'object') throw new DownloadEditError('链接格式不正确')
  const row = input as Record<string, unknown>
  if (typeof row.id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.id)) throw new DownloadEditError('链接编号不正确')
  if (typeof row.title !== 'string' || !row.title.trim() || row.title.trim().length > 180) throw new DownloadEditError('请填写 1–180 字的发布名称')
  if (typeof row.quality !== 'string' || row.quality.trim().length > 80) throw new DownloadEditError('字幕和画质最多 80 字')
  if (typeof row.kind !== 'string' || !Object.hasOwn(DOWNLOAD_KINDS, row.kind)) throw new DownloadEditError('链接类型不正确')
  const raw = typeof row.url === 'string' ? row.url.trim() : ''
  const share = row.kind === 'cloud' || row.kind === 'file' || row.kind === 'page' ? cloudDownload(raw, row.code) : null
  if (row.kind === 'cloud' && !share) throw new DownloadEditError('请填写支持的网盘分享链接')
  if (share && row.code && !downloadCode(row.code)) throw new DownloadEditError('提取码须为 2–16 个字母或数字')
  const kind = share ? 'cloud' : row.kind as DownloadLink['kind']
  const url = share?.url || (kind === 'magnet' ? (infoHash(raw) ? raw : '') : httpsLink(raw))
  if (!url) throw new DownloadEditError(kind === 'magnet' ? '请填写带有效 BT 哈希的磁力链接' : '请填写完整的 HTTPS 链接')
  if (kind === 'file' && !fileDownloadUrl(url)) throw new DownloadEditError('请填写视频或压缩包的文件直链')
  const group = row.group
  if (group !== 'season' && group !== 'range' && group !== 'episode' && group !== 'mixed' && group !== 'other') throw new DownloadEditError('请选择收录范围')
  const episode = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > (eps || 99999)) throw new DownloadEditError('集数超出作品范围')
    return value
  }
  const first = group === 'range' || group === 'episode' ? episode(row.first) : null
  const last = group === 'range' ? episode(row.last) : first
  if (group === 'range' && last! <= first!) throw new DownloadEditError('末集须大于起始集')
  return { id: row.id, title: row.title.trim(), kind, url, group, first, last, quality: row.quality.trim(), ...(share?.code ? { code: share.code } : {}) }
}

function parseEpisodePlan(raw: unknown): EpisodeDownloadPlan | null {
  if (raw === null) return null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DownloadEditError('逐集直链格式不正确')
  const plan = raw as Record<string, unknown>
  if (typeof plan.total !== 'number' || !Number.isSafeInteger(plan.total) || plan.total < 1 || plan.total > MAX_DOWNLOAD_EPISODES) {
    throw new DownloadEditError(`总集数须在 1–${MAX_DOWNLOAD_EPISODES} 之间`)
  }
  if (!plan.links || typeof plan.links !== 'object' || Array.isArray(plan.links) || typeof plan.infer !== 'boolean') throw new DownloadEditError('逐集直链格式不正确')
  const links: Record<string, string> = {}
  for (const [episode, value] of Object.entries(plan.links)) {
    if (!/^[1-9]\d*$/.test(episode) || Number(episode) > plan.total) throw new DownloadEditError('已填写的集数超出总集数')
    const url = fileDownloadUrl(value)
    if (typeof value !== 'string' || (value.trim() && !url)) throw new DownloadEditError(`第 ${episode} 集请填写 HTTPS 文件直链`)
    links[episode] = url
  }
  return { total: plan.total, infer: plan.infer, links }
}

export function saveManual(id: number, eps: number, input: unknown, actor: number, title: string): ManualDownloads {
  const body = input as Partial<ManualDownloads> | null
  if (!body || typeof body.revision !== 'string' || !Array.isArray(body.links) || body.links.length > 50) throw new DownloadEditError('每部作品最多可补充 50 条链接')
  // 小型目录写入在同一事件循环内完成。版本随删除最后一条也更新，旧编辑页不能复活已删除的链接
  const previous = readManual(id)
  if (previous.revision !== body.revision) throw new DownloadEditError('链接已被其他管理员修改，请重新打开编辑', 409)
  const episodePlan = body.episodePlan === undefined ? previous.episodePlan : parseEpisodePlan(body.episodePlan)
  const links = body.links.map(link => parseLink(link, Math.max(eps, episodePlan?.total ?? 0, previous.episodePlan?.total ?? 0)))
  if (new Set(links.map(link => link.id)).size !== links.length) throw new DownloadEditError('链接编号重复')
  const next: ManualDownloads = { revision: randomUUID(), links, ...(episodePlan != null ? { episodePlan } : {}) }
  mkdirSync(directory, { recursive: true })
  const temp = join(directory, `${next.revision}.tmp`)
  try {
    writeFileSync(temp, JSON.stringify(next), { flag: 'wx' })
    commitCatalogFile(fileOf(id), temp, () => {
      if (readManual(id).revision !== previous.revision) throw new DownloadEditError('链接已被其他管理员修改，请重新打开编辑', 409)
      if (JSON.stringify(previous.links) !== JSON.stringify(links)) {
        const old = new Map(previous.links.map(link => [link.id, JSON.stringify(link)]))
        const added = links.filter(link => !old.has(link.id)).length
        const edited = links.filter(link => old.has(link.id) && old.get(link.id) !== JSON.stringify(link)).length
        const removed = old.size + added - links.length
        const detail = [added && `新增 ${added} 条`, edited && `修改 ${edited} 条`, removed && `移除 ${removed} 条`].filter(Boolean).join('、')
        recordAdminAction(actor, links.length ? 'download.set' : 'download.clear', id, title, detail || '调整资源顺序')
      }
      if (JSON.stringify(previous.episodePlan ?? null) !== JSON.stringify(episodePlan ?? null)) {
        const detail = episodePlan ? [changedEpisodes(previous.episodePlan?.links ?? {}, episodePlan.links),
          previous.episodePlan?.total !== episodePlan.total && `共 ${episodePlan.total} 集`,
          previous.episodePlan?.infer !== episodePlan.infer && (episodePlan.infer ? '开启链接推算' : '关闭链接推算'),
        ].filter(Boolean).join('；') : '清除逐集设置'
        recordAdminAction(actor, 'download.episodes', id, title, detail)
      }
      return true
    })
  } finally { rmSync(temp, { force: true }) }
  return next
}
