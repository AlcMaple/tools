import { NextClient, NEXT_ORIGIN, parseNextAuth, type NextAuth } from '../../shared/xifan-next'
import { proxyReady } from '../http'
import { xifanSessionFor, type XifanCookieSession, DESKTOP_UA, XifanLocalRateLimitError } from './session'

const clients = new WeakMap<XifanCookieSession, NextClient>()
let requestQueue = Promise.resolve()
let lastStarted = 0
let pending = 0
export class XifanTimeout extends Error {
  constructor(readonly stage: string, label: string) { super('稀饭' + label + '超时') }
}
const transport: ConstructorParameters<typeof NextClient>[0] = async (url, method, headers, body, signal) => {
  if (pending >= 12) throw new XifanLocalRateLimitError()
  const [stage, label] = url.includes('/issue-web-playback') ? ['PLAYBACK', '播放地址签发']
    : url.includes('/anime/') ? ['DETAIL', '选集加载']
    : url.includes('/auth/') ? ['AUTH', '身份验证'] : ['REQUEST', '请求']
  const start = Date.now()
  let dispatched = 0, received = 0, status = 0
  pending++
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
  try {
    await proxyReady
    const gate = requestQueue.then(async () => {
      const delay = 1000 - (Date.now() - lastStarted)
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      deadline.throwIfAborted()
      lastStarted = Date.now()
    })
    requestQueue = gate.catch(() => undefined)
    await gate
    dispatched = Date.now()
    const response = await fetch(url, { method, headers: { ...headers, 'User-Agent': DESKTOP_UA, Referer: `${NEXT_ORIGIN}/` }, body, redirect: 'error', signal: deadline })
    received = Date.now()
    status = response.status
    return { status: response.status, body: await response.text(), retryAfter: response.headers.get('retry-after') ?? undefined }
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown'
    console.error(`[xifan:request] stage=${stage} error=${name} ownerCancelled=${!!signal?.aborted}`)
    if (!signal?.aborted && deadline.aborted && deadline.reason?.name === 'TimeoutError') {
      throw dispatched ? new XifanTimeout(stage, label) : new XifanTimeout('QUEUE', '请求排队')
    }
    throw error
  } finally {
    pending--
    const end = Date.now()
    console.log(`[xifan:request] stage=${stage} status=${status} queueMs=${(dispatched || end) - start} headersMs=${dispatched ? (received || end) - dispatched : '-'} bodyMs=${received ? end - received : '-'} totalMs=${end - start}`)
  }
}
const anonymous = new NextClient(transport, async () => null, async () => {})
export function nextXifan(uid: number | null = null): NextClient {
  if (uid === null) return anonymous
  const session = xifanSessionFor(uid)
  let client = clients.get(session)
  if (!client) {
    client = new NextClient(transport, async () => {
      const raw = session.getCookie('next_auth')
      return raw ? parseNextAuth(JSON.parse(raw)) : null
    }, async (auth: NextAuth | null) => session.setNextAuth(auth))
    clients.set(session, client)
  }
  return client
}
