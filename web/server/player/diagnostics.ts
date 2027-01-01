import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../data-dir'

const dir = join(dataDir, 'player-diagnostics')
const day = 86400000
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)
let mutedUntil = 0
let cleanedDate = ''

// 单进程内串行检查大小和追加，清理失败时暂停归档，不能让旧文件在限额外继续增长
function maintain(now: number, work: () => void) {
  if (now < mutedUntil) return
  try {
    work()
  } catch (error) {
    mutedUntil = now + 3600000
    console.error('[player:diagnostics] 暂停归档一小时', error)
  }
}

export function pruneFragments(now: number) {
  maintain(now, () => {
    mkdirSync(dir, { recursive: true })
    const oldest = date(now - 179 * day)
    for (const file of readdirSync(dir)) {
      if (/^\d{4}-\d{2}-\d{2}\.log$/.test(file) && file.slice(0, 10) < oldest) unlinkSync(join(dir, file))
    }
    cleanedDate = date(now)
  })
}
pruneFragments(Date.now())
setInterval(() => pruneFragments(Date.now()), 3600000).unref()

let minute = -1
const counts = new Map<string, number>()
// 普通面包屑不能挤掉分片诊断，重复报错和不断变化的消息都要有上限
export function acceptPlayerLog(msg: string, now = Date.now()) {
  const slot = Math.floor(now / 60000)
  if (minute !== slot) {
    counts.clear()
    minute = slot
  }
  const fragment = msg.startsWith('hls-frag ')
  const bucket = fragment ? 'fragment' : 'other'
  const total = counts.get(bucket) ?? 0
  if (total >= (fragment ? 60 : 120)) return false
  const key = 'msg:' + (fragment ? msg.replace(/ (incident|transfer|at|t|ahead|firstMs|idleMs|elapsedMs)=[^ ]+/g, '') : msg)
  const repeated = counts.get(key) ?? 0
  if (repeated >= 3) return false
  counts.set(key, repeated + 1)
  counts.set(bucket, total + 1)
  if (fragment && /^hls-frag( [a-zA-Z]+=[a-zA-Z0-9._*/-]+)+$/.test(msg) && !msg.includes('//')) {
    if (cleanedDate !== date(now)) pruneFragments(now)
    maintain(now, () => {
      const path = join(dir, date(now) + '.log')
      const line = new Date(now).toISOString() + ' ' + msg + '\n'
      const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
      if (size + Buffer.byteLength(line) <= 256 * 1024) appendFileSync(path, line, { mode: 0o600 })
    })
  }
  return true
}
