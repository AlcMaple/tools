import { app } from 'electron'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { netRequest } from '../shared/net-request'

interface WebDavConfig {
  account: string
  appPassword: string
  remotePath: string
}

/**
 * 旧版曾把三类资料分别备份，迁移需逐份读取。
 */
type WebDavKind = 'homework' | 'anime' | 'miaoyu'

const WEBDAV_BASE = 'https://dav.jianguoyun.com/dav/'

function configPath(): string {
  return join(app.getPath('userData'), 'webdav_config.json')
}

/**
 * 把「可能是老的完整文件路径」或「基准目录」统一规范化成基准目录,始终返回不带头尾斜杠的
 * 纯目录路径,方便后面 join 文件名。
 */
function normalizeBaseFolder(raw: string): string {
  let p = (raw || '').trim().replace(/^\/+|\/+$/g, '')
  if (!p) return ''
  // 结尾是 .json → 老配置的完整文件路径,取父目录
  if (/\.json$/i.test(p)) {
    const slash = p.lastIndexOf('/')
    p = slash >= 0 ? p.slice(0, slash) : ''
  }
  return p.replace(/^\/+|\/+$/g, '')
}

function fileNameFor(kind: WebDavKind): string {
  switch (kind) {
    case 'homework': return 'homework.json'
    case 'anime': return 'anime.json'
    case 'miaoyu': return 'miaoyu.json'
  }
}

function joinRemote(basePath: string, kind: WebDavKind): string {
  const base = normalizeBaseFolder(basePath)
  const name = fileNameFor(kind)
  return base ? `${base}/${name}` : name
}

async function loadConfig(): Promise<WebDavConfig | null> {
  try {
    const data = await readFile(configPath(), 'utf-8')
    const parsed = JSON.parse(data) as WebDavConfig
    return { ...parsed, remotePath: normalizeBaseFolder(parsed.remotePath || '') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('坚果云旧设置无法读取', { cause: error })
    return null
  }
}

function authHeader(account: string, appPassword: string): string {
  return 'Basic ' + Buffer.from(`${account}:${appPassword}`).toString('base64')
}

export async function readLegacyWebDav(): Promise<Partial<Record<WebDavKind, string>>> {
  const config = await loadConfig()
  if (!config || (!config.account && !config.appPassword)) return {}
  if (!config.account || !config.appPassword) throw new Error('旧版坚果云登录信息不完整')
  const fixture = !app.isPackaged && process.env.MAPLETOOLS_TEST_USER_DATA && process.env.MAPLETOOLS_TEST_WEBDAV_URL
  const base = fixture && /^http:\/\/127\.0\.0\.1:\d+\/test-dav\/$/.test(fixture) ? fixture : WEBDAV_BASE
  const result: Partial<Record<WebDavKind, string>> = {}
  for (const kind of ['anime', 'homework', 'miaoyu'] as const) {
    const path = joinRemote(config.remotePath, kind).split('/').map(encodeURIComponent).join('/')
    const response = await netRequest(base + path, {
      headers: { Authorization: authHeader(config.account, config.appPassword) },
      timeoutMs: 45_000,
      maxBytes: 256 * 1024 * 1024,
      redirect: 'manual',
    })
    if (response.status === 404) continue
    if (response.status !== 200) throw new Error(`坚果云读取 ${fileNameFor(kind)} 失败（HTTP ${response.status}）`)
    result[kind] = response.body.toString('utf8')
  }
  return result
}
