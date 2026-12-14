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
import { asLibraryRow, type DesktopAccount, type DesktopCredentials, type DesktopRegistration } from '../../../web/shared/desktop-library'
import { DEVELOPMENT_LOGIN } from '../../../web/shared/development-account'

const WEB_SESSION_COOKIE = '__Host-mt_session'
const LEGACY_WEB_SESSION_COOKIE = 'mt_session'
const PUBLIC_SITE = 'https://anime.alcmaple.cn'
const DEVELOPMENT_SITE = 'http://localhost:5174'
const PREVIOUS_DEVELOPMENT_SITE = 'http://localhost:5173'
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

function siteOrigin(raw: unknown, loopbackOnly = false): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const url = new URL(raw)
    const loopback = loopbackHosts.has(url.hostname)
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined
    if (loopbackOnly && !loopback) return undefined
    if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.origin
  } catch { /* 无效地址不会成为账号服务 */ }
  return undefined
}

const productionOrigin = (!app.isPackaged && process.env.MAPLETOOLS_TEST_USER_DATA
  ? siteOrigin(process.env.MAPLETOOLS_TEST_PRODUCTION_WEB_URL, true) : undefined) ?? PUBLIC_SITE
const configuredSite = !app.isPackaged ? process.env.MAPLETOOLS_WEB_URL?.trim() : undefined
const launchOverride = siteOrigin(configuredSite)
const invalidDevelopmentAddress = !!configuredSite && !launchOverride

function requestOrigin(origin: string): string {
  // 老测试账号改连新端口时，继续用原地址查找本机记录和离线改动
  return !launchOverride && origin === PREVIOUS_DEVELOPMENT_SITE ? DEVELOPMENT_SITE : origin
}

interface WebAccountState {
  token: string
  username: string
  origin: string
  accountId: number
  // 登录曾因 401 被服务器判失效时置位，让界面能告诉用户「需要重新登录」，而不是当成新用户直接隐藏同步入口。
  expired: boolean
}

function normalizeAccount(raw: unknown, origin: string): WebAccountState {
  const value = raw && typeof raw === 'object' ? raw as Partial<WebAccountState> : {}
  return {
    token: typeof value.token === 'string' ? value.token : '',
    username: typeof value.username === 'string' ? value.username : '',
    origin,
    accountId: Number.isSafeInteger(Number(value.accountId)) && Number(value.accountId) > 0
      ? Number(value.accountId)
      : 0,
    expired: value.expired === true && !value.token,
  }
}

interface AccountProfiles {
  activeOrigin: string | null
  developmentOrigin?: string
  legacyOrigin: string
  accounts: Record<string, WebAccountState>
}

const accountStore = new JsonStore<AccountProfiles>('web_account.json', raw => {
  const value = asLibraryRow(raw)
  const previousOrigin = siteOrigin(value?.origin) ?? (value?.token && !value.origin ? productionOrigin : undefined)
  const previousDevelopment = siteOrigin(value?.developmentOrigin) ?? (previousOrigin !== productionOrigin ? previousOrigin : undefined)
  const devSite = launchOverride ?? previousDevelopment
  const developmentOrigin = app.isPackaged ? undefined
    : devSite && devSite !== productionOrigin ? devSite : DEVELOPMENT_SITE
  const saved = asLibraryRow(value?.accounts)
  const accounts: Record<string, WebAccountState> = {}
  for (const [key, account] of Object.entries(saved ?? {})) {
    const origin = siteOrigin(key)
    if (origin) accounts[origin] = normalizeAccount(account, origin)
  }
  if (!saved && previousOrigin) accounts[previousOrigin] = normalizeAccount(value, previousOrigin)
  // 旧的手动开发环境会话未按测试账号登录，升级后由用户重新登录决定去向。
  const savedOrigin = value?.activeOrigin === undefined ? productionOrigin : siteOrigin(value.activeOrigin)
  const allowed = savedOrigin === productionOrigin || (!invalidDevelopmentAddress && savedOrigin === developmentOrigin)
  const active = savedOrigin && allowed ? accounts[savedOrigin] : undefined
  const activeOrigin = active && (active.token || active.expired) ? active.origin : null
  const legacyOrigin = siteOrigin(value?.legacyOrigin) ?? previousOrigin ?? productionOrigin
  return { activeOrigin, developmentOrigin, legacyOrigin, accounts }
})

const accountListeners = new Set<() => void>()
let accountConnection = new AbortController()
export function onWebAccountChange(listener: () => void): () => void {
  accountListeners.add(listener)
  return () => { accountListeners.delete(listener) }
}
function accountChanged(): void {
  accountConnection.abort()
  accountConnection = new AbortController()
  for (const listener of accountListeners) listener()
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.webContents.isDestroyed()) window.webContents.send('desktop-library:account-changed')
  }
}

function getAccount(): WebAccountState {
  const profile = accountStore.current()
  return (profile.activeOrigin ? profile.accounts[profile.activeOrigin] : undefined) ?? normalizeAccount(undefined, productionOrigin)
}

export const readWebAccount = async (): Promise<WebAccountState> => getAccount()

function getStatus(): DesktopAccount {
  const profile = accountStore.current()
  const { token, ...account } = getAccount()
  const environment = account.origin === productionOrigin ? 'production' : 'development'
  return { ...account, loggedIn: !!token, environment, legacyOrigin: profile.legacyOrigin }
}

function setAccount(next: WebAccountState): void {
  const old = getAccount()
  const profiles = accountStore.current()
  const activeOrigin = next.token || next.expired ? next.origin : null
  accountStore.set({ ...profiles, activeOrigin, accounts: { ...profiles.accounts, [next.origin]: next } })
  if (profiles.activeOrigin !== activeOrigin || old.token !== next.token || old.expired !== next.expired) accountChanged()
}

export function legacyDataOrigin(): string {
  return accountStore.current().legacyOrigin
}

export function isProductionAccountOrigin(origin: string): boolean {
  return origin === productionOrigin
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

export function rememberVerifiedAccount(username: string, accountId: number, token: string, origin: string): void {
  const current = getAccount()
  if (current.origin !== origin || !current.token || current.token !== token || (current.accountId > 0 && current.accountId !== accountId)) {
    throw new Error('同步账号已变化，请重新读取网页版')
  }
  setAccount({ ...current, username, accountId })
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
  origin?: string
  timeoutMs?: number
  idleTimeoutMs?: number
  contentType?: string
} = {}): Promise<NetResult> {
  const account = getAccount()
  if (options.origin !== undefined && options.origin !== account.origin) {
    throw new WebRequestError('ORIGIN_CHANGED', '数据环境已切换', 409)
  }
  if (!account.token) throw new WebRequestError('AUTH_REQUIRED', '请先在设置中登录网页版账号', 401)
  if (options.accountId !== undefined && account.accountId !== options.accountId) {
    throw new WebRequestError('ACCOUNT_CHANGED', '同步账号已变化，请重新读取网页版', 403)
  }
  const connection = accountConnection.signal
  const signal = options.signal ? AbortSignal.any([options.signal, connection]) : connection
  let res: NetResult
  try { res = await netRequest(`${requestOrigin(account.origin)}${path}`, {
    method: options.method,
    body: options.body,
    headers: { ...requestHeaders(account.token), ...(options.contentType ? { 'Content-Type': options.contentType } : {}) },
    timeoutMs: options.timeoutMs ?? 15000,
    idleTimeoutMs: options.idleTimeoutMs,
    maxBytes: options.maxBytes,
    signal,
    redirect: 'manual',
  }) } catch (cause) { throw Object.assign(new WebRequestError(signal.aborted ? 'ABORTED' : 'NETWORK', cause instanceof Error ? cause.message : String(cause)), { cause }) }
  if (connection.aborted) throw new WebRequestError('ACCOUNT_CHANGED', '同步账号已切换，旧请求已停止')
  if (res.status === 401) {
    setAccount({ ...account, token: '', expired: true })
    throw new WebRequestError('AUTH_REQUIRED', '网页版登录已失效，请重新登录', 401)
  }
  return res
}

export async function webAccountLines(path: string, body: string | undefined, signal: AbortSignal, onLine: (value: unknown) => void, idleMs?: number): Promise<void> {
  const account = getAccount()
  if (!account.token) throw new WebRequestError('AUTH_REQUIRED', '请先在设置中登录当前网站账号', 401)
  if (!path.startsWith('/api/order-judge/')) throw new Error('INVALID_JUDGE_ENDPOINT')
  const connection = accountConnection.signal
  try {
    await netLines(requestOrigin(account.origin) + path, { headers: requestHeaders(account.token), body, signal: AbortSignal.any([signal, connection]), idleMs }, value => {
      if (connection.aborted) throw new WebRequestError('ACCOUNT_CHANGED', '同步账号已切换，旧响应已停止')
      onLine(value)
    })
  } catch (error) {
    if (error instanceof WebRequestError && error.status === 401 && !connection.aborted) {
      setAccount({ ...account, token: '', expired: true })
    }
    throw error
  }
}

async function authenticate(action: 'login' | 'register', input: DesktopCredentials & { confirm?: string }): Promise<DesktopAccount> {
  const username = typeof input?.username === 'string' ? input.username.trim() : ''
  const password = typeof input?.password === 'string' ? input.password : ''
  if (!username || !password) throw new Error('请填写用户名和密码')

  const registering = action === 'register'
  if (registering && password !== input.confirm) throw new Error('两次输入的密码不一致')
  if (input.origin !== undefined && input.origin !== getAccount().origin) throw new Error('登录状态已变化，请重试')
  const testAccount = username === DEVELOPMENT_LOGIN && password === DEVELOPMENT_LOGIN
  if (registering && testAccount) throw new Error('请为正式账号使用其他密码')

  let origin = productionOrigin
  if (!registering && !app.isPackaged && testAccount) {
    const { developmentOrigin } = accountStore.current()
    if (!developmentOrigin || invalidDevelopmentAddress) {
      throw new Error('MAPLETOOLS_WEB_URL 必须是 HTTPS 站点或本机开发地址')
    }
    origin = developmentOrigin
  }
  const destination = requestOrigin(origin)
  const label = registering ? '注册' : '登录'
  const connection = accountConnection.signal
  let res: NetResult
  try {
    res = await netRequest(`${destination}/api/auth/${action}`, {
      method: 'POST',
      headers: requestHeaders(),
      body: JSON.stringify({ username, password, confirm: registering ? input.confirm : undefined }),
      timeoutMs: 15000,
      signal: connection,
      redirect: 'manual',
    })
  } catch (cause) {
    if (destination === DEVELOPMENT_SITE && cause instanceof Error && cause.message.includes('ERR_CONNECTION_REFUSED')) {
      throw new Error('本地测试服务未启动，请用 npm run dev:test 启动桌面', { cause })
    }
    throw cause
  }
  if (connection.aborted) throw new Error('登录状态已变化，请重试')
  if (destination === DEVELOPMENT_SITE && (res.status === 404 || String(res.headers['content-type']).includes('text/html'))) {
    throw new Error('本地测试服务的账号接口不可用，请检查 npm run dev:test 的终端输出')
  }
  if (res.status !== 200) throw responseError(res, `${label}失败`)

  const token = sessionCookie(res)
  const body = responseJson(res)
  if (!token) throw new Error('未收到登录会话，请重新登录')
  const canonicalName = typeof body.username === 'string' ? body.username : username
  const accountId = typeof body.id === 'number' && Number.isSafeInteger(body.id) && body.id > 0 ? body.id : 0
  setAccount({ token, username: canonicalName, origin, accountId, expired: false })
  return getStatus()
}

export function registerWebAccountIpc(): void {
  ipcMain.handle('web-account:status', () => getStatus())
  ipcMain.handle('web-account:login', (_event, input: DesktopCredentials) => authenticate('login', input))
  ipcMain.handle('web-account:register', (_event, input: DesktopRegistration) => authenticate('register', input))

  ipcMain.handle('web-account:logout', async () => {
    setAccount(normalizeAccount(undefined, getAccount().origin))
    return getStatus()
  })

  ipcMain.handle('web-account:track-cover', async (_event, reference: string) => {
    const { origin, pathname, hash } = new URL(reference)
    const owner = Number(hash.match(/^#maple-account=([1-9]\d*)$/)?.[1])
    if (origin !== getAccount().origin || !/^\/api\/tracks\/-?[1-9]\d*\/cover-file$/.test(pathname) || !Number.isSafeInteger(owner)) {
      throw new Error('网页版追番封面地址无效')
    }
    const res = await authedRequest(pathname, { maxBytes: COVER_IMAGE_MAX_BYTES, accountId: owner, origin })
    if (res.status === 404) return undefined
    if (res.status !== 200) throw responseError(res, '读取网页版封面失败')
    const type = res.headers['content-type']
    if (typeof type !== 'string' || !COVER_IMAGE_TYPES.includes(type as typeof COVER_IMAGE_TYPES[number])) throw new Error('网页版封面格式无效')
    return `data:${type};base64,${res.body.toString('base64')}`
  })
}
