import { ipcMain, app } from 'electron'
import { readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import { netRequest } from '../shared/net-request'

interface WebDavConfig {
  account: string
  appPassword: string
  /**
   * WebDAV 上的基准目录 —— 各类数据的文件名在运行时拼到后面。
   *
   * 向后兼容:老配置存的是完整文件路径,加载时检测到结尾是 `.json` 就自动取父目录当基准
   * 并把规范化后的值写回磁盘,下次启动就是干净的。
   */
  remotePath: string
}

/**
 * 同步数据的分类。每类对应远端一个独立 JSON 文件,rev 和冲突检测各自独立。
 * 新增类型在这里加即可,主进程会自动把它拼到基准路径后面。
 */
export type WebDavKind = 'homework' | 'anime' | 'miaoyu'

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

async function loadConfig(strict = false): Promise<WebDavConfig | null> {
  try {
    const data = await readFile(configPath(), 'utf-8')
    const parsed = JSON.parse(data) as WebDavConfig
    return { ...parsed, remotePath: normalizeBaseFolder(parsed.remotePath || '') }
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('坚果云旧设置无法读取', { cause: error })
    return null
  }
}

function authHeader(account: string, appPassword: string): string {
  return 'Basic ' + Buffer.from(`${account}:${appPassword}`).toString('base64')
}

export async function readLegacyWebDav(): Promise<Partial<Record<WebDavKind, string>>> {
  const config = await loadConfig(true)
  if (!config || (!config.account && !config.appPassword)) return {}
  if (!config.account || !config.appPassword) throw new Error('请在设置中补齐坚果云迁移账号和应用密码')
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

export function registerWebDavIpc(): void {
  ipcMain.handle('webdav:get-config', async () => {
    return await loadConfig()
  })

  ipcMain.handle('webdav:save-config', async (_e, config: WebDavConfig) => {
    // 保存时同步规范化，防止用户在 Settings 里粘了完整文件路径
    const fixed: WebDavConfig = {
      account: config.account,
      appPassword: config.appPassword,
      remotePath: normalizeBaseFolder(config.remotePath || ''),
    }
    await writeFile(configPath(), JSON.stringify(fixed, null, 2), 'utf-8')
    return true
  })

  ipcMain.handle('webdav:test', async () => {
    const cfg = await loadConfig()
    if (!cfg?.account || !cfg?.appPassword) throw new Error('请先填写账号和应用密码')
    const res = await netRequest(WEBDAV_BASE, {
      method: 'PROPFIND',
      headers: {
        Authorization: authHeader(cfg.account, cfg.appPassword),
        Depth: '0',
      },
    })
    if (res.status === 401) throw new Error('认证失败，请检查账号和应用密码')
    if (res.status < 200 || res.status >= 300) throw new Error(`连接失败 (HTTP ${res.status})`)
    return true
  })
}
