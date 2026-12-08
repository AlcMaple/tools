// 追番与接单评估复用网站会话，但保持各自的数据通道，避免同一资料出现两个来源。
//
// JWT 只存在主进程的 userData JSON 里；preload / renderer 只能拿登录状态和
// 同步结果，永远接触不到令牌。请求固定发往 MapleTools 网页版，不接受 renderer
// 传 URL，避免把这个 IPC 变成任意网络请求入口。
import { app, BrowserWindow, ipcMain } from 'electron'
import { JsonStore } from '../shared/json-store'
import { netRequest, type NetResult } from '../shared/net-request'
import { netLines, WebRequestError } from '../shared/net-lines'
import { COVER_IMAGE_MAX_BYTES, COVER_IMAGE_TYPES } from '../../../web/shared/cover-image'

export const WEB_BASE = (process.env.MAPLETOOLS_WEB_URL || 'https://anime.alcmaple.cn').replace(/\/+$/, '')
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
  if (old.token !== next.token || old.origin !== next.origin) {
    for (const listener of accountListeners) listener()
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send('desktop-library:account-changed')
    }
  }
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

export async function rememberVerifiedAccount(username: string, accountId: number, token: string): Promise<void> {
  const current = await accountStore.read()
  if (!current.token || current.token !== token || (current.accountId > 0 && current.accountId !== accountId)) {
    throw new Error('同步账号已变化，请重新读取网页版')
  }
  setAccount({ ...current, username, origin: WEB_BASE, accountId })
}

function responseError(res: NetResult, fallback: string): Error {
  const body = responseJson(res)
  return new Error(typeof body.error === 'string' && body.error ? body.error : `${fallback} (HTTP ${res.status})`)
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
  body?: string | Buffer
  signal?: AbortSignal
  maxBytes?: number
  accountId?: number
  timeoutMs?: number
  contentType?: string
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
    headers: { ...requestHeaders(account.token), ...(options.contentType ? { 'Content-Type': options.contentType } : {}) },
    timeoutMs: options.timeoutMs ?? 15000,
    maxBytes: options.maxBytes,
    signal: options.signal,
  }) } catch (cause) { throw Object.assign(new WebRequestError(options.signal?.aborted ? 'ABORTED' : 'NETWORK', cause instanceof Error ? cause.message : String(cause)), { cause }) }
  if ((await accountStore.read()).token !== account.token) throw new WebRequestError('ACCOUNT_CHANGED', '同步账号已切换，旧请求已停止。')
  if (res.status === 401) {
    setAccount({ ...account, token: '', expired: true })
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
      setAccount({ ...account, token: '', expired: true })
    }
    throw error
  }
}

export function registerWebAccountIpc(): void {
  ipcMain.handle('web-account:status', async () => {
    const account = await accountStore.read()
    return {
      loggedIn: !!account.token,
      username: account.username,
      origin: WEB_BASE,
      accountId: account.origin === WEB_BASE ? account.accountId : 0,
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
    const accountId = typeof body.id === 'number' && Number.isSafeInteger(body.id) && body.id > 0 ? body.id : 0
    setAccount({ token, username: canonicalName, origin: WEB_BASE, accountId, expired: false })
    return { loggedIn: true, username: canonicalName, origin: WEB_BASE, accountId, expired: false }
  })

  ipcMain.handle('web-account:logout', async () => {
    setAccount({ token: '', username: '', origin: '', accountId: 0, expired: false })
    return { loggedIn: false, username: '', origin: WEB_BASE, accountId: 0, expired: false }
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
}
