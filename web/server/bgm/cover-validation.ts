import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { sniffCoverMime } from '../../shared/cover-image'

// 按字节而不是文件名记住解码结果，同路径损坏或换图不会沿用旧结论
const checked = new Map<string, Promise<boolean>>()

export function validCover(bytes: Uint8Array, mime: string): Promise<boolean> {
  const type = sniffCoverMime(bytes)
  if (!type || type !== (mime === 'image/jpg' ? 'image/jpeg' : mime)) return Promise.resolve(false)
  const key = createHash('sha256').update(bytes).digest('hex')
  const existing = checked.get(key)
  if (existing) return existing
  const job = sharp(bytes, { animated: true, failOn: 'warning', limitInputPixels: 32_000_000 })
    .raw().toBuffer().then(() => true, error => {
      console.warn('[cover] 图片解码失败', key.slice(0, 12), error)
      return false
    })
  if (checked.size >= 2048) checked.delete(checked.keys().next().value!)
  checked.set(key, job)
  return job
}
