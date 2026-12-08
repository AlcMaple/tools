import { ipcMain, app, nativeImage } from 'electron'
import { join } from 'path'
import { mkdir, writeFile, access } from 'fs/promises'
import { createHash } from 'crypto'

/**
 * 妙语库的用户上传图片落地。
 *
 * 文字走 localStorage,**图片走本地文件 + archivist:// 显示**:数据里只存 `{hash, ext}`
 * (内容寻址、可移植),显示时才拼出 URL —— 不持久化任何机器绝对路径。
 */
function imagesDir(): string {
  return join(app.getPath('userData'), 'miaoyu-images')
}

// 目录只建一次;失败时清空 promise 让下次重试,不缓存失败。
let dirReady: Promise<void> | null = null
function ensureDir(): Promise<void> {
  if (!dirReady) {
    dirReady = mkdir(imagesDir(), { recursive: true })
      .then(() => undefined)
      .catch((e) => { dirReady = null; throw e })
  }
  return dirReady
}

// 绝对路径 → archivist:// URL(逐段编码,host 用占位的 `local`)—— standard scheme 不接受空 host。
function toArchivistUrl(absPath: string): string {
  const fwd = absPath.replace(/\\/g, '/')
  const withSlash = fwd.startsWith('/') ? fwd : '/' + fwd
  return 'archivist://local' + withSlash.split('/').map(encodeURIComponent).join('/')
}

// 上传图的最大宽度:截图普遍不超过 2K,超了就缩。既省盘,也让后续同步(图片以 base64 进 JSON)
// 的体积可控。截图含文字,这个质量下仍清晰可读。
const MAX_WIDTH = 1600

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

function parseDataUrl(dataUrl: string): { buf: Buffer; ext: string } {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl)
  if (!m) throw new Error('不是合法的图片 data URL')
  const ext = EXT_BY_MIME[m[1].toLowerCase()] ?? 'png'
  return { buf: Buffer.from(m[2], 'base64'), ext }
}

export function registerMiaoyuIpc(): void {
  // 返回图片目录的 archivist base(已编码),渲染层用 `${base}/${hash}.${ext}` 拼具体 URL。
  // 只在页面挂载时取一次。
  ipcMain.handle('miaoyu:images-base', async () => {
    await ensureDir()
    return toArchivistUrl(imagesDir())
  })

  // 存一张图（接收 data URL）。超宽就缩 + 转 JPEG 压体积；按内容 sha1 命名去重
  // （同一张截图反复粘贴只落一次盘）。返回 {hash, ext} 存进数据。
  ipcMain.handle('miaoyu:save-image', async (_e, dataUrl: string) => {
    await ensureDir()
    let { buf, ext } = parseDataUrl(dataUrl)
    // gif 保留动图原样；其余超宽则缩并转 jpg。
    if (ext !== 'gif') {
      const img = nativeImage.createFromBuffer(buf)
      const { width } = img.getSize()
      if (width > MAX_WIDTH) {
        buf = img.resize({ width: MAX_WIDTH }).toJPEG(88)
        ext = 'jpg'
      }
    }
    const hash = createHash('sha1').update(buf).digest('hex')
    const file = join(imagesDir(), `${hash}.${ext}`)
    try {
      await access(file) // 已存在（同内容）→ 跳过写
    } catch {
      await writeFile(file, buf)
    }
    return { hash, ext }
  })
}
