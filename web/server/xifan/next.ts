import { NextClient, NextEndpointPool, NEXT_ORIGIN, parseEndpointTxt, parseNextAuth, type NextAuth } from '../../shared/xifan-next'
import { proxyReady } from '../http'
import { xifanSessionFor, type XifanCookieSession, DESKTOP_UA, XifanLocalRateLimitError } from './session'

const clients = new WeakMap<XifanCookieSession, NextClient>()
const hostQueues = new Map<string, { tail: Promise<void>; lastStarted: number }>()
let pending = 0
export class XifanTimeout extends Error {
  constructor(readonly stage: string, label: string) { super('稀饭' + label + '超时') }
}

async function discoverEndpoints(txtNames: readonly string[], signal?: AbortSignal): Promise<string[]> {
  await proxyReady
  for (const name of txtNames) {
    if (signal?.aborted) break
    const timeout = AbortSignal.timeout(3_000)
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const response = await fetch(`https://dns.alidns.com/resolve?name=${encodeURIComponent(name)}&type=TXT`, {
        headers: { Accept: 'application/dns-json' },
        redirect: 'error',
        signal: reqSignal,
      })
      if (!response.ok) continue
      const origins = parseEndpointTxt(await response.json())
      if (origins.length > 0) return origins
    } catch (error) {
      if (signal?.aborted) break
      console.warn(`[xifan:endpoints] TXT 查询失败 name=${name}:`, error instanceof Error ? error.message : String(error))
    }
  }
  return []
}

const apiPool = new NextEndpointPool({ discover: discoverEndpoints })

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = (): void => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const transport: ConstructorParameters<typeof NextClient>[0] = async (url, method, headers, body, signal) => {
  if (pending >= 12) throw new XifanLocalRateLimitError()
  const host = new URL(url).host
  const [stage, label] = url.includes('/issue-web-playback') ? ['PLAYBACK', '播放地址签发']
    : url.includes('/search_animes') ? ['SEARCH', '搜索']
    : url.includes('/anime/') ? ['DETAIL', '选集加载']
    : url.includes('/auth/') ? ['AUTH', '身份验证'] : ['REQUEST', '请求']
  const start = Date.now()
  let dispatched = 0, received = 0, status = 0
  pending++
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
  try {
    await proxyReady
    let slot = hostQueues.get(host)
    if (!slot) {
      slot = { tail: Promise.resolve(), lastStarted: 0 }
      hostQueues.set(host, slot)
    }
    const gate = slot.tail.then(async () => {
      deadline.throwIfAborted()
      const delay = 1000 - (Date.now() - slot.lastStarted)
      if (delay > 0) await sleepWithSignal(delay, deadline)
      deadline.throwIfAborted()
      slot.lastStarted = Date.now()
    })
    slot.tail = gate.catch(() => undefined)
    await gate
    dispatched = Date.now()
    const response = await fetch(url, { method, headers: { ...headers, 'User-Agent': DESKTOP_UA, Referer: `${NEXT_ORIGIN}/` }, body, redirect: 'error', signal: deadline })
    received = Date.now()
    status = response.status
    return { status: response.status, body: await response.text(), retryAfter: response.headers.get('retry-after') ?? undefined }
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown'
    const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
    const aborted = signal?.aborted ? String((signal.reason as { name?: unknown } | undefined)?.name ?? 'aborted') : 'no'
    console.error(`[xifan:request] stage=${stage} host=${host} error=${name} aborted=${aborted}${cause ? ' cause=' + String(cause) : ''}`)
    if (!signal?.aborted && deadline.aborted && deadline.reason?.name === 'TimeoutError') {
      throw dispatched ? new XifanTimeout(stage, label) : new XifanTimeout('QUEUE', '请求排队')
    }
    throw error
  } finally {
    pending--
    const end = Date.now()
    console.log(`[xifan:request] stage=${stage} host=${host} status=${status} queueMs=${(dispatched || end) - start} headersMs=${dispatched ? (received || end) - dispatched : '-'} bodyMs=${received ? end - received : '-'} totalMs=${end - start}`)
  }
}
const anonymous = new NextClient(transport, async () => null, async () => {}, { pool: apiPool })
export function nextXifan(uid: number | null = null): NextClient {
  if (uid === null) return anonymous
  const session = xifanSessionFor(uid)
  let client = clients.get(session)
  if (!client) {
    client = new NextClient(transport, async () => {
      const raw = session.getCookie('next_auth')
      return raw ? parseNextAuth(JSON.parse(raw)) : null
    }, async (auth: NextAuth | null) => session.setNextAuth(auth), { pool: apiPool })
    clients.set(session, client)
  }
  return client
}
