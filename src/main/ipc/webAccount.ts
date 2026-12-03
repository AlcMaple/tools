// 追番与接单评估复用网站会话，但保持各自的数据通道，避免同一资料出现两个来源。
//
// JWT 只存在主进程的 userData JSON 里；preload / renderer 只能拿登录状态和
// 同步结果，永远接触不到令牌。请求固定发往 MapleTools 网页版，不接受 renderer
// 传 URL，避免把这个 IPC 变成任意网络请求入口。
import { app, ipcMain } from 'electron'
import { JsonStore } from '../shared/json-store'
import { netRequest, type NetResult } from '../shared/net-request'
import { netLines, WebRequestError } from '../shared/net-lines'
import { COVER_IMAGE_MAX_BYTES, COVER_IMAGE_TYPES } from '../../../web/shared/cover-image'
import { parsePlaybackBindings, playbackBindingKey, type PlaybackBindingEntry } from '../../../web/shared/playback-binding'

export const WEB_BASE = (process.env.MAPLETOOLS_WEB_URL || 'https://anime.alcmaple.cn').replace(/\/+$/, '')
const SYNC_SCHEMA = 2
const WEB_SESSION_COOKIE = '__Host-mt_session'
const LEGACY_WEB_SESSION_COOKIE = 'mt_session'

interface WebAccountState {
  token: string
  username: string
  origin: string
  accountId: number
  // 登录曾因 401 被服务器判失效时置位，让界面能告诉用户「需要重新登录」，而不是当成新用户直接隐藏同步入口。
  expired: boolean
}

interface SyncPushInput {
  accountId: number
  baseRev: number
  data: unknown[]
  deletedIds: number[]
  playbackChanges?: PlaybackBindingEntry[]
}

interface SyncIdentity {
  syncSchema: number
  accountId: number
  username: string
}

interface SyncSnapshot extends SyncIdentity {
  rev: number
  data: unknown[]
  playbackBindings?: PlaybackBindingEntry[]
}

const accountStore = new JsonStore<WebAccountState>('web_account.json', (raw) => {
  const value = raw && typeof raw === 'object' ? raw as Partial<WebAccountState> : {}
  return {
    token: typeof value.token === 'string' ? value.token : '',
    username: typeof value.username === 'string' ? value.username : '',
    origin: typeof value.origin === 'string' ? value.origin : '',
    accountId: Number.isSafeInteger(Number(value.accountId)) && Number(value.accountId) > 0
      ? Number(value.accountId)
      : 0,
    expired: value.expired === true && !value.token,
  }
})

const accountListeners = new Set<() => void>()
export function onWebAccountChange(listener: () => void): () => void {
  accountListeners.add(listener)
  return () => { accountListeners.delete(listener) }
}
export const readWebAccount = (): Promise<WebAccountState> => accountStore.read()
function setAccount(next: WebAccountState): void {
  const old = accountStore.current()
  accountStore.set(next)
  if (old.token !== next.token || old.origin !== next.origin) for (const listener of accountListeners) listener()
}

function responseJson(res: NetResult): Record<string, unknown> {
  try {
    const value = JSON.parse(res.body.toString('utf-8')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function syncIdentity(body: Record<string, unknown>): SyncIdentity {
  const syncSchema = Number(body.syncSchema)
  const accountId = Number(body.accountId)
  const username = typeof body.username === 'string' ? body.username : ''
  if (syncSchema !== SYNC_SCHEMA) throw new Error('网页版同步协议版本不匹配，请先更新两端')
  if (!Number.isSafeInteger(accountId) || accountId <= 0 || !username) {
    throw new Error('网页版同步响应缺少账号身份，请先更新网页版服务')
  }
  return { syncSchema, accountId, username }
}

function syncSnapshot(body: Record<string, unknown>): SyncSnapshot {
  const identity = syncIdentity(body)
  const rev = Number(body.rev)
  if (!Number.isSafeInteger(rev) || rev < 0 || !Array.isArray(body.data) || (body.count !== undefined && body.count !== body.data.length)) {
    throw new Error('网页版同步响应格式无效')
  }
  syncTrackIds(body.data)
  const playbackBindings = body.playbackBindings === undefined ? undefined : parsePlaybackBindings(body.playbackBindings)
  if (playbackBindings === null) throw new Error('网页版返回的片源绑定格式无效')
  return { ...identity, rev, data: body.data, playbackBindings }
}

function syncTrackIds(data: unknown[]): Set<number> {
  const ids = new Set<number>()
  for (const raw of data) {
    const id = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).bgmId : undefined
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id === 0) throw new Error('追番同步记录缺少有效编号')
    if (ids.has(id)) throw new Error(`追番同步记录的编号重复：${id}`)
    ids.add(id)
  }
  return ids
}

async function rememberVerifiedAccount(username: string, accountId: number): Promise<void> {
  const current = await accountStore.read()
  if (!current.token || (current.accountId > 0 && current.accountId !== accountId)) {
    throw new Error('同步账号已变化，请重新读取网页版')
  }
  setAccount({ ...current, username, origin: WEB_BASE, accountId })
}

function responseError(res: NetResult, fallback: string): Error {
  const body = responseJson(res)
  return new Error(typeof body.error === 'string' && body.error ? body.error : `${fallback} (HTTP ${res.status})`)
}

function isJsonResponse(res: NetResult): boolean {
  const entry = Object.entries(res.headers).find(([key]) => key.toLowerCase() === 'content-type')
  const value = Array.isArray(entry?.[1]) ? entry[1].join(';') : entry?.[1] || ''
  return value.toLowerCase().includes('application/json')
}

function ensureSyncEndpoint(res: NetResult): void {
  // 旧版线上服务会让 GET 命中 SPA 兜底（200 HTML），POST 则直接 404。两种情况都
  // 不是用户数据或网络问题，明确指出服务端版本，避免用户反复登录、重试上传。
  if (res.status === 404 || !isJsonResponse(res)) {
    throw new Error('网页版服务器尚未部署追番同步接口，请先更新网页版服务')
  }
}

function sessionCookie(res: NetResult): string {
  const entry = Object.entries(res.headers).find(([key]) => key.toLowerCase() === 'set-cookie')
  const values = Array.isArray(entry?.[1]) ? entry[1] : entry?.[1] ? [entry[1]] : []
  for (const value of values) {
    // 线上服务使用浏览器安全前缀 `__Host-mt_session`；本地开发仍会返回旧名。
    // `Set-Cookie` 一项的第一个 name=value 才是 cookie 本体，后面的分号内容均为属性。
    const match = value.match(/^(?:__Host-)?mt_session=([^;]+)/)
    if (match?.[1]) return match[1]
  }
  return ''
}

function requestHeaders(token = ''): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': `MapleTools/${app.getVersion()}`,
    'X-Maple-Client': 'desktop',
  }
  if (token) {
    // 生产端只读取 __Host-mt_session，开发端仍读取 mt_session。Electron 是手动构造
    // Cookie 请求头，不受浏览器对 __Host- 前缀的写入限制；同一 JWT 同时带两名可兼容两端。
    headers.Cookie = `${WEB_SESSION_COOKIE}=${token}; ${LEGACY_WEB_SESSION_COOKIE}=${token}`
  }
  return headers
}

export async function authedRequest(path: string, options: {
  method?: string
  body?: string
  signal?: AbortSignal
  maxBytes?: number
  accountId?: number
} = {}): Promise<NetResult> {
  const account = await accountStore.read()
  if (!account.token) throw new WebRequestError('AUTH_REQUIRED', '请先在设置中登录网页版账号', 401)
  if (options.accountId !== undefined && account.accountId !== options.accountId) {
    throw new WebRequestError('ACCOUNT_CHANGED', '同步账号已变化，请重新读取网页版', 403)
  }
  if (account.origin && account.origin !== WEB_BASE) {
    throw new WebRequestError('ORIGIN_CHANGED', `网页版同步目标已从 ${account.origin} 变为 ${WEB_BASE}，请重新登录确认`, 409)
  }
  let res: NetResult
  try { res = await netRequest(`${WEB_BASE}${path}`, {
    method: options.method,
    body: options.body,
    headers: requestHeaders(account.token),
    timeoutMs: 15000,
    maxBytes: options.maxBytes,
    signal: options.signal,
  }) } catch (cause) { throw Object.assign(new WebRequestError(options.signal?.aborted ? 'ABORTED' : 'NETWORK', cause instanceof Error ? cause.message : String(cause)), { cause }) }
  if ((await accountStore.read()).token !== account.token) throw new WebRequestError('ACCOUNT_CHANGED', '同步账号已切换，旧请求已停止。')
  if (res.status === 401) {
    setAccount({ token: '', username: '', origin: '', accountId: 0, expired: true })
    throw new WebRequestError('AUTH_REQUIRED', '网页版登录已失效，请重新登录', 401)
  }
  return res
}

export async function webAccountLines(path: string, body: string | undefined, signal: AbortSignal, onLine: (value: unknown) => void, idleMs?: number): Promise<void> {
  const account = await accountStore.read()
  if (!account.token || account.origin && account.origin !== WEB_BASE) throw new WebRequestError('AUTH_REQUIRED', '请先在设置中登录当前网站账号。', 401)
  if (!path.startsWith('/api/order-judge/')) throw new Error('INVALID_JUDGE_ENDPOINT')
  try {
    await netLines(WEB_BASE + path, { headers: requestHeaders(account.token), body, signal, idleMs }, value => {
      if (accountStore.current().token !== account.token) throw new WebRequestError('ACCOUNT_CHANGED', '同步账号已切换，旧响应已停止。')
      onLine(value)
    })
  } catch (error) {
    if (error instanceof WebRequestError && error.status === 401 && (await accountStore.read()).token === account.token) {
      setAccount({ token: '', username: '', origin: '', accountId: 0, expired: true })
    }
    throw error
  }
}

export function registerWebAccountIpc(): void {
  ipcMain.handle('web-account:status', async () => {
    const account = await accountStore.read()
    return {
      loggedIn: !!account.token,
      username: account.token ? account.username : '',
      origin: WEB_BASE,
      accountId: account.token ? account.accountId : 0,
      expired: account.expired,
    }
  })

  ipcMain.handle('web-account:login', async (_event, input: { username: string; password: string }) => {
    const username = typeof input?.username === 'string' ? input.username.trim() : ''
    const password = typeof input?.password === 'string' ? input.password : ''
    if (!username || !password) throw new Error('请填写用户名和密码')

    const res = await netRequest(`${WEB_BASE}/api/auth/login`, {
      method: 'POST',
      headers: requestHeaders(),
      body: JSON.stringify({ username, password }),
      timeoutMs: 15000,
    })
    if (res.status !== 200) throw responseError(res, '登录失败')

    const token = sessionCookie(res)
    const body = responseJson(res)
    if (!token) throw new Error('登录成功但没有收到会话令牌')
    const canonicalName = typeof body.username === 'string' ? body.username : username
    setAccount({ token, username: canonicalName, origin: WEB_BASE, accountId: 0, expired: false })
    return { loggedIn: true, username: canonicalName, origin: WEB_BASE, accountId: 0, expired: false }
  })

  ipcMain.handle('web-account:logout', async () => {
    setAccount({ token: '', username: '', origin: '', accountId: 0, expired: false })
    return { loggedIn: false, username: '', origin: WEB_BASE, accountId: 0, expired: false }
  })

  ipcMain.handle('web-account:pull-tracks', async () => {
    const res = await authedRequest('/api/tracks/sync')
    ensureSyncEndpoint(res)
    if (res.status !== 200) throw responseError(res, '读取网页版追番失败')
    const snapshot = syncSnapshot(responseJson(res))
    await rememberVerifiedAccount(snapshot.username, snapshot.accountId)
    return { ...snapshot, origin: WEB_BASE }
  })

  ipcMain.handle('web-account:track-cover', async (_event, reference: string) => {
    const { origin, pathname, hash } = new URL(reference)
    const owner = Number(hash.match(/^#maple-account=([1-9]\d*)$/)?.[1])
    if (origin !== new URL(WEB_BASE).origin || !/^\/api\/tracks\/-?[1-9]\d*\/cover-file$/.test(pathname) || !Number.isSafeInteger(owner)) {
      throw new Error('网页版追番封面地址无效')
    }
    const res = await authedRequest(pathname, { maxBytes: COVER_IMAGE_MAX_BYTES, accountId: owner })
    if (res.status === 404) return undefined
    if (res.status !== 200) throw responseError(res, '读取网页版封面失败')
    const type = res.headers['content-type']
    if (typeof type !== 'string' || !COVER_IMAGE_TYPES.includes(type as typeof COVER_IMAGE_TYPES[number])) throw new Error('网页版封面格式无效')
    return `data:${type};base64,${res.body.toString('base64')}`
  })

  ipcMain.handle('web-account:push-tracks', async (_event, input: SyncPushInput) => {
    if (!input || !Number.isSafeInteger(input.accountId) || input.accountId <= 0 || !Number.isSafeInteger(input.baseRev) || input.baseRev < 0
      || !Array.isArray(input.data) || !Array.isArray(input.deletedIds)) throw new Error('上传请求缺少同步账号、版本或变更列表')
    const ids = syncTrackIds(input.data)
    const playbackChanges = input.playbackChanges === undefined ? undefined : parsePlaybackBindings(input.playbackChanges)
    if (playbackChanges === null) throw new Error('上传的片源绑定格式无效')
    const payload = {
      syncSchema: SYNC_SCHEMA,
      accountId: input.accountId,
      baseRev: input.baseRev,
      data: input.data,
      deletedIds: input.deletedIds,
      playbackChanges,
    }
    const res = await authedRequest('/api/tracks/sync', {
      method: 'PATCH',
      accountId: input.accountId,
      body: JSON.stringify(payload),
    })
    if (res.status === 404 || res.status === 405) throw new Error('网页版服务需更新后才能安全上传追番')
    ensureSyncEndpoint(res)
    const body = responseJson(res)
    if (res.status === 409) {
      return {
        ok: false,
        conflict: true,
        rev: Number(body.rev) || 0,
        serverCount: Number(body.serverCount) || 0,
        error: typeof body.error === 'string' ? body.error : '服务器上有你还没拉取过的改动',
      }
    }
    if (res.status !== 200) throw responseError(res, '上传网页版追番失败')
    const identity = syncIdentity(body)
    const rev = Number(body.rev)
    const count = Number(body.count)
    if (!Number.isSafeInteger(rev) || rev < 0 || !Number.isSafeInteger(count) || count < 0) {
      throw new Error('网页版上传响应格式无效')
    }
    // HTTP 200 只表示事务提交；立刻从同一 Cookie / origin 回读，防协议降级、账号串线或后续写入
    // 被误报成“已同步”。回读失败时不更新本地同步基线。
    const verifyRes = await authedRequest('/api/tracks/sync', { accountId: input.accountId })
    ensureSyncEndpoint(verifyRes)
    if (verifyRes.status !== 200) throw responseError(verifyRes, '上传后校验失败')
    const verified = syncSnapshot(responseJson(verifyRes))
    const saved = syncTrackIds(verified.data)
    if (
      verified.rev !== rev ||
      verified.data.length !== count ||
      identity.accountId !== input.accountId ||
      verified.accountId !== identity.accountId ||
      verified.username !== identity.username ||
      [...ids].some(id => !saved.has(id)) ||
      input.deletedIds.some(id => saved.has(id))
    ) {
      throw new Error('网页版数据在上传后发生变化，请重新读取并确认')
    }
    if (playbackChanges?.length) {
      if (!verified.playbackBindings) throw new Error('请先更新网页版服务，再上传播放片源')
      const savedBindings = new Map(verified.playbackBindings.map(entry => [playbackBindingKey(entry.bgmId, entry.source), entry.binding]))
      if (playbackChanges.some(entry =>
        JSON.stringify(savedBindings.get(playbackBindingKey(entry.bgmId, entry.source))) !== JSON.stringify(entry.binding))) {
        throw new Error('网页版片源在上传后发生变化，请重新拉取并确认')
      }
    }
    await rememberVerifiedAccount(verified.username, verified.accountId)
    return {
      ok: true,
      conflict: false,
      rev,
      count,
      data: verified.data,
      playbackBindings: verified.playbackBindings,
      syncSchema: identity.syncSchema,
      accountId: identity.accountId,
      username: identity.username,
      origin: WEB_BASE,
    }
  })
}
