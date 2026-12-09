import { app, BrowserWindow, ipcMain } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { unzipSync } from 'fflate'
import {
  asLibraryRow, desktopLocalKeys, DESKTOP_IMAGE_MAX_BYTES, DESKTOP_IMAGE_NAME,
  type DesktopAccountScope, type DesktopLibraryBatch, type DesktopLibraryJournal,
} from '../../../web/shared/desktop-library'
import { authedRequest, isProductionAccountOrigin, legacyDataOrigin, readWebAccount, rememberVerifiedAccount } from './webAccount'
import { logError } from '../shared/logger'
import { COVER_IMAGE_MAX_BYTES, sniffCoverMime } from '../../../web/shared/cover-image'
import { setTimeout as delay } from 'node:timers/promises'

const root = () => join(app.getPath('userData'), 'desktop-library')
const scope = ({ origin, accountId }: DesktopAccountScope) => createHash('sha256').update(JSON.stringify([origin, accountId])).digest('hex')
const statePath = (owner: DesktopAccountScope) => join(root(), scope(owner) + '.json')
const legacyOwnerPath = (owner: DesktopAccountScope) => owner.origin === legacyDataOrigin()
  ? join(root(), 'legacy-owner')
  : join(root(), 'legacy-owner-' + createHash('sha256').update(owner.origin).digest('hex'))
const readJson = (body: Buffer) => asLibraryRow(JSON.parse(body.toString('utf8')))
const largeRead = { timeoutMs: 30 * 60_000, idleTimeoutMs: 90_000 }
const libraryWrite = { timeoutMs: 120_000, idleTimeoutMs: 45_000 }

async function bytesIfPresent(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function accountScope({ accountId, origin }: DesktopAccountScope): Promise<void> {
  const current = await readWebAccount()
  if (!Number.isSafeInteger(accountId) || accountId <= 0 || accountId !== current.accountId || current.origin !== origin) {
    throw new Error('同步账号或数据环境已变化')
  }
}

async function save(path: string, data: Buffer | string, verify = false): Promise<void> {
  const temporary = path + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, data, { mode: 0o600, flag: 'wx', flush: true })
  if (verify && !(await readFile(temporary)).equals(Buffer.from(data))) throw new Error('迁移备份校验失败')
  // Windows can temporarily lock the previous journal while it is being read or scanned.
  for (const wait of [0, 30, 90, 200, 450]) {
    if (wait) await delay(wait)
    try {
      await rename(temporary, path)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') || wait === 450) throw error
    }
  }
}

const writeTails = new Map<string, Promise<void>>()

function saveJournal(owner: DesktopAccountScope, journal: DesktopLibraryJournal): Promise<void> {
  const data = JSON.stringify(journal)
  const key = scope(owner)
  const task = (writeTails.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await mkdir(root(), { recursive: true })
    await save(statePath(owner), data)
  })
  writeTails.set(key, task)
  return task.finally(() => {
    if (writeTails.get(key) === task) writeTails.delete(key)
  })
}

function imageDir(): string { return join(app.getPath('userData'), 'miaoyu-images') }
const coverArchive = (owner: DesktopAccountScope) => join(root(), scope(owner), 'legacy-covers')

async function installedSource(): Promise<Record<string, string>> {
  await mkdir(root(), { recursive: true })
  const file = join(root(), randomUUID() + '.html')
  await writeFile(file, '<!doctype html><meta charset="utf-8">', { flag: 'wx' })
  const reader = new BrowserWindow({ show: false, skipTaskbar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  try {
    await reader.loadFile(file)
    return await reader.webContents.executeJavaScript(`
      Object.fromEntries(${JSON.stringify(Object.values(desktopLocalKeys))}
        .map(key => [key, localStorage.getItem(key)]).filter(([, value]) => value !== null))
    `)
  } finally {
    reader.destroy()
    await unlink(file)
  }
}

async function oldCover(reference: string): Promise<Buffer | undefined> {
  const url = new URL(reference)
  if (url.protocol !== 'archivist:' || (url.hostname && url.hostname !== 'local')) return undefined
  const pathname = decodeURIComponent(url.pathname).replace(/^\/([a-z]:)/i, '$1')
  if (!isAbsolute(pathname)) return undefined
  let path: string
  try { path = await realpath(pathname) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const inside = ['covers', 'covers-v2'].some(dir => {
    const child = relative(join(app.getPath('userData'), dir), path)
    return !!child && !child.startsWith('..' + sep) && child !== '..' && !isAbsolute(child)
  })
  if (!inside) return undefined
  return bytesIfPresent(path)
}

function checkedImage(name: string, bytes: Buffer): Buffer {
  if (!DESKTOP_IMAGE_NAME.test(name) || bytes.length > DESKTOP_IMAGE_MAX_BYTES
    || createHash('sha1').update(bytes).digest('hex') !== name.split('.')[0]) {
    throw new Error(`妙语库图片校验失败：${name}`)
  }
  return bytes
}

async function siteError(status: number, bytes: Buffer, message: string): Promise<never> {
  let detail: unknown
  try { detail = readJson(bytes)?.error } catch { /* 旧版站点可能返回 HTML */ }
  const reason = typeof detail === 'string' ? detail : message
  const suffix = `（HTTP ${status}）`
  throw new Error(reason.endsWith(suffix) ? reason : reason + suffix)
}

function handle<T extends unknown[], Result>(name: string, run: (...args: T) => Promise<Result>): void {
  ipcMain.handle('desktop-library:' + name, async (_event, ...args: T) => {
    try { return await run(...args) }
    catch (error) {
      logError('desktop-library:' + name, error)
      throw error
    }
  })
}

export function registerDesktopLibraryIpc(): void {
  handle('load', async (owner: DesktopAccountScope) => {
    await accountScope(owner)
    await writeTails.get(scope(owner))
    const state = await bytesIfPresent(statePath(owner))
    const importedBy = await bytesIfPresent(legacyOwnerPath(owner))
    await accountScope(owner)
    return { journal: state ? readJson(state) : null, legacyOwned: importedBy ? importedBy.toString() === scope(owner) : null }
  })
  handle('save', async (owner: DesktopAccountScope, journal: DesktopLibraryJournal) => {
    await accountScope(owner)
    await saveJournal(owner, journal)
  })
  handle('installed-source', async (owner: DesktopAccountScope) => {
    await accountScope(owner)
    if (app.isPackaged || !isProductionAccountOrigin(owner.origin)) return {}
    const records = await installedSource()
    await accountScope(owner)
    return records
  })
  handle('judge-summary', async (owner: DesktopAccountScope) => {
    await accountScope(owner)
    const result = await authedRequest('/api/order-judge', { ...owner, ...largeRead, maxBytes: 64 * 1024 * 1024 })
    if (result.status !== 200) await siteError(result.status, result.body, '读取接单评估失败')
    const body = readJson(result.body)
    if (!Array.isArray(body?.projects) || typeof body.seq !== 'number') throw new Error('接单评估数据不完整')
    return { count: body.projects.length, seq: body.seq }
  })
  handle('backup', async (owner: DesktopAccountScope, sources: unknown, localImages: string[], webImages: string[], covers: [string, string][], selectedCovers: [string, string][]) => {
    await accountScope(owner)
    const dir = join(root(), 'migration-backups', scope(owner), new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID())
    await mkdir(dir, { recursive: true })
    await save(join(dir, 'sources.json'), JSON.stringify(sources), true)
    for (const name of new Set(localImages)) {
      if (!DESKTOP_IMAGE_NAME.test(name)) throw new Error('妙语库图片文件名不正确')
      const bytes = await bytesIfPresent(join(imageDir(), name))
      if (!bytes) throw new Error(`本机妙语库截图缺失：${name}`)
      await save(join(dir, name), checkedImage(name, bytes), true)
    }
    for (const name of new Set(webImages)) {
      if (!DESKTOP_IMAGE_NAME.test(name)) throw new Error('账号妙语库图片文件名不正确')
      const result = await authedRequest('/api/tracks/desktop-image/' + name, { ...owner, ...largeRead, maxBytes: DESKTOP_IMAGE_MAX_BYTES })
      if (result.status !== 200) await siteError(result.status, result.body, '备份账号妙语库截图失败')
      await save(join(dir, name), checkedImage(name, result.body), true)
    }
    {
      const result = await authedRequest('/api/backup/export?format=zip', { ...owner, ...largeRead, maxBytes: 230 * 1024 * 1024 })
      if (result.status !== 200 || result.body.subarray(0, 4).toString('hex') !== '504b0304') {
        await siteError(result.status, result.body, '网页版追番备份失败')
      }
      const files = unzipSync(result.body, { filter: file => file.name === 'data.json' })
      const data = files['data.json'] && readJson(Buffer.from(files['data.json']))
      if (!data || data.format !== 'mapletools-backup' || data.version !== 1
        || asLibraryRow(data.exportedBy)?.userId !== owner.accountId || !Array.isArray(data.tracks)
        || !asLibraryRow(data.orderJudge)) throw new Error('网页版账号备份校验失败')
      await save(join(dir, 'web.zip'), result.body, true)
    }
    const archived = new Map<string, string>()
    for (const [id, reference] of covers) {
      if (!/^-?[1-9]\d*$/.test(id)) continue
      const bytes = await oldCover(reference)
      const type = bytes ? sniffCoverMime(bytes) : ''
      if (!bytes || !type) {
        throw new Error(`旧封面文件不可用，记录 ${id}`)
      }
      const name = createHash('sha1').update(bytes).digest('hex') + '.' + type.slice(6)
      if (!await bytesIfPresent(join(dir, name))) await save(join(dir, name), bytes, true)
      if (!selectedCovers.some(pair => pair[0] === id && pair[1] === reference)) continue
      if (bytes.length > COVER_IMAGE_MAX_BYTES) throw new Error(`旧封面超过 4 MB，记录 ${id}`)
      await mkdir(coverArchive(owner), { recursive: true })
      const path = join(coverArchive(owner), name)
      if (!await bytesIfPresent(path)) await save(path, bytes, true)
      archived.set(reference, name)
    }
    const pending = Object.fromEntries(selectedCovers.map(([id, reference]) => {
      const name = archived.get(reference)
      if (!name) throw new Error(`未找到已校验的迁移封面，记录 ${id}`)
      return [id, name]
    }))
    await accountScope(owner)
    await save(join(dir, 'complete'), '1', true)
    return pending
  })
  handle('claim', async (owner: DesktopAccountScope) => {
    await accountScope(owner)
    await mkdir(root(), { recursive: true })
    try { await writeFile(legacyOwnerPath(owner), scope(owner), { flag: 'wx', mode: 0o600, flush: true }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if ((await bytesIfPresent(legacyOwnerPath(owner)))?.toString() !== scope(owner)) throw new Error('本机旧记录已由另一个账号迁移')
    }
  })
  handle('snapshot', async (owner: DesktopAccountScope, version?: { rev: number; viewRev: number }) => {
    const { token } = await readWebAccount()
    const { accountId, origin } = owner
    const query = version ? `&rev=${Number(version.rev)}&viewRev=${Number(version.viewRev)}` : ''
    const result = await authedRequest('/api/tracks/sync?desktop=1' + query, {
      origin, accountId: accountId || undefined, ...largeRead, maxBytes: 64 * 1024 * 1024,
    })
    if (result.status !== 200) await siteError(result.status, result.body, '读取追番同步失败')
    const body = readJson(result.body)
    if (!body || body.desktopSchema !== 1 || typeof body.accountId !== 'number' || typeof body.username !== 'string') {
      throw new Error('网页版服务尚未启用自动同步')
    }
    if (accountId && body.accountId !== accountId) throw new Error('同步账号或数据环境已变化')
    rememberVerifiedAccount(body.username, body.accountId, token, origin)
    if (body.unchanged === true) return null
    if (!Array.isArray(body.data) || body.count !== body.data.length || !Array.isArray(body.playbackBindings)
      || !asLibraryRow(body.privateData) || !asLibraryRow(body.tombstones) || !Array.isArray(body.images)
      || !Number.isSafeInteger(body.rev) || !Number.isSafeInteger(body.viewRev)) {
      throw new Error('网页版追番同步数据不完整')
    }
    return { ...body, origin }
  })
  handle('write', async (owner: DesktopAccountScope, batch: DesktopLibraryBatch) => {
    await accountScope(owner)
    if (batch.accountId !== owner.accountId) throw new Error('同步账号已变化')
    const result = await authedRequest('/api/tracks/sync', {
      method: 'PATCH', ...owner, body: JSON.stringify({ ...batch, desktopSchema: 1 }),
      ...libraryWrite, maxBytes: 128 * 1024,
    })
    const body = /^\s*\{/.test(result.body.subarray(0, 64).toString('utf8')) ? readJson(result.body) : undefined
    if (result.status === 409 && body?.conflict === true) return false
    if (result.status === 413) return 'too-large'
    if (result.status !== 200) await siteError(result.status, result.body, '保存账号数据失败')
    if (body?.desktopSchema !== 1 || body.batchId !== batch.batchId || body.accountId !== batch.accountId
      || typeof body.rev !== 'number' || !Number.isSafeInteger(body.rev) || body.rev <= batch.baseRev) {
      throw new Error('账号数据保存回执无效')
    }
    return body.rev
  })
  handle('image', async (owner: DesktopAccountScope, name: string, action: 'put' | 'get') => {
    await accountScope(owner)
    if (!DESKTOP_IMAGE_NAME.test(name)) throw new Error('妙语库图片文件名不正确')
    const path = join(imageDir(), name)
    const local = await bytesIfPresent(path)
    if (action === 'get' && local) { checkedImage(name, local); return true }
    if (action === 'put') {
      const bytes = local
      if (!bytes) throw new Error(`妙语库图片缺失：${name}`)
      checkedImage(name, bytes)
      const res = await authedRequest('/api/tracks/desktop-image/' + name, {
        ...owner, method: 'PUT', body: bytes, contentType: 'application/octet-stream', timeoutMs: 10 * 60_000, idleTimeoutMs: 45_000,
      })
      if (res.status !== 200) await siteError(res.status, res.body, '保存妙语库图片失败')
      return true
    }
    const res = await authedRequest('/api/tracks/desktop-image/' + name, { ...owner, ...largeRead, maxBytes: DESKTOP_IMAGE_MAX_BYTES })
    if (res.status !== 200) await siteError(res.status, res.body, '读取妙语库图片失败')
    await mkdir(imageDir(), { recursive: true })
    await save(path, checkedImage(name, res.body))
    return true
  })
  handle('upload-legacy-cover', async (owner: DesktopAccountScope, id: string, name: string) => {
    await accountScope(owner)
    if (!/^-?[1-9]\d*$/.test(id) || !DESKTOP_IMAGE_NAME.test(name)) throw new Error('旧封面编号无效')
    const bytes = checkedImage(name, await readFile(join(coverArchive(owner), name)))
    const type = sniffCoverMime(bytes)
    if (!type || bytes.length > COVER_IMAGE_MAX_BYTES) throw new Error('旧封面文件无效')
    const boundary = randomUUID()
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const result = await authedRequest(`/api/tracks/${id}/cover?desktopMissingOnly=1`, {
      ...owner, ...libraryWrite, method: 'POST', body, contentType: `multipart/form-data; boundary=${boundary}`,
    })
    if (result.status !== 200 && result.status !== 404) await siteError(result.status, result.body, '迁移旧封面失败')
  })
}
