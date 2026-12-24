import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'

const dir = mkdtempSync(join(tmpdir(), 'xifan-search-'))
process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
process.env.NODE_ENV = 'production'
process.env.DATA_DIR = dir
process.env.AUTH_SECRET = randomBytes(48).toString('hex')

const { db } = await import('../server/db')
const { issueSession } = await import('../server/auth')
const { default: xifan } = await import('../server/xifan')

const app = new Hono()
app.get('/login', async c => {
  const username = 'searchfixture' + c.req.query('n')
  const uid = Number(db.prepare('INSERT INTO users(username,pass_hash,created_at) VALUES(?,?,?)').run(username, 'unused', new Date().toISOString()).lastInsertRowid)
  await issueSession(c, { uid, username, tv: 0 })
  return c.text('ok')
})
app.route('/api/xifan', xifan)

const realFetch = globalThis.fetch
const realTimeout = AbortSignal.timeout
// 缩短生产超时（保留 >1000ms 以覆盖真实每主机限速队列），验证 /api/xifan/search 路由与共享容灾池、504 错误码、429/503 零重试与客户端取消。
AbortSignal.timeout = ms => realTimeout(ms === 20_000 ? 2200 : ms === 6_000 ? 1200 : ms === 3_000 ? 120 : ms)

let mode: 'failover' | 'all-timeout' | 'http-429' | 'http-503' | 'abort' = 'failover'
const seen: string[] = []
let abortedInFetch = false

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input))
  seen.push(url.origin + url.pathname)
  if (url.hostname === 'dns.alidns.com') {
    return Response.json({ Answer: [] })
  }
  const hang = () => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal
    const guard = setTimeout(() => reject(new Error('missing abort')), 3000)
    signal?.addEventListener('abort', () => {
      clearTimeout(guard)
      if (mode === 'abort') abortedInFetch = true
      reject(signal.reason)
    }, { once: true })
  })
  if (mode === 'all-timeout' || mode === 'abort') return hang()
  if (mode === 'http-429') return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '30' } })
  if (mode === 'http-503') return Response.json({ error: 'upstream_error' }, { status: 503 })
  if (url.origin === 'https://api.xifanacg.com') return hang()
  if (url.origin === 'https://rzmsnqblptbceicadbyd.galentwww.cn') {
    return Response.json([{
      id: 1718,
      title: '来自深渊 烈日的黄金乡',
      cover_url: 'https://img2.moedot.net/r/800/pic/cover/l/ae/18/298477_eBaQ8.jpg',
      release_year: 2022,
      current_episodes: 12,
      is_finished: true,
      anime_type: { id: 2, name: '完结旧番' },
      total_count: 1,
    }])
  }
  throw new Error('unexpected origin ' + url.origin)
}

try {
  const cookie1 = (await app.request('/login?n=1')).headers.get('set-cookie')!.split(';')[0]
  const cookie2 = (await app.request('/login?n=2')).headers.get('set-cookie')!.split(';')[0]
  const postSearch = (cookie: string, keyword: string, signal?: AbortSignal) =>
    app.request('/api/xifan/search', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword }),
      signal,
    })

  // 1) 主域名超时自动切备用节点，用户拿到真实结果
  mode = 'failover'
  const res1 = await postSearch(cookie1, '来自深渊 烈日的黄金乡')
  assert.equal(res1.status, 200)
  const body1 = await res1.json()
  assert.equal(body1.needsCaptcha, false)
  assert.equal(body1.data[0].xifanId, 1718)
  assert.equal(body1.data[0].episode, '全 12 集')
  assert.equal(body1.data[0].area, '完结旧番')
  assert.deepEqual(seen, [
    'https://api.xifanacg.com/rest/v1/rpc/search_animes',
    'https://rzmsnqblptbceicadbyd.galentwww.cn/rest/v1/rpc/search_animes',
  ])

  // 2) 另一账号共享容灾状态，直接命中健康的备用节点
  seen.length = 0
  const res2 = await postSearch(cookie2, '来自深渊')
  assert.equal(res2.status, 200)
  assert.deepEqual(seen, ['https://rzmsnqblptbceicadbyd.galentwww.cn/rest/v1/rpc/search_animes'])

  // 3) 429 / 503 绝不跨节点重试
  seen.length = 0
  mode = 'http-429'
  const res429 = await postSearch(cookie1, '来自深渊')
  assert.equal(res429.status, 429)
  assert.equal(res429.headers.get('retry-after'), '30')
  assert.equal(seen.length, 1)

  seen.length = 0
  mode = 'http-503'
  const res503 = await postSearch(cookie1, '来自深渊')
  assert.equal(res503.status, 502)
  assert.equal(seen.length, 1)

  // 4) 客户端取消：排队中与已发出后都会立即中止，不继续切节点
  seen.length = 0
  mode = 'abort'
  const acQueue = new AbortController()
  setTimeout(() => acQueue.abort(), 30)
  const queueAbortStart = Date.now()
  const resQueueAbort = await postSearch(cookie1, '来自深渊', acQueue.signal)
  assert.equal(resQueueAbort.status, 499)
  assert(Date.now() - queueAbortStart < 400, '排队取消不应等满 1 秒间隔')
  assert.equal(seen.length, 0)

  await new Promise(resolve => setTimeout(resolve, 1050))
  seen.length = 0
  abortedInFetch = false
  const acFetch = new AbortController()
  setTimeout(() => acFetch.abort(), 40)
  const resFetchAbort = await postSearch(cookie1, '来自深渊', acFetch.signal)
  assert.equal(resFetchAbort.status, 499)
  assert.equal(abortedInFetch, true)
  assert.equal(seen.length, 1)

  // 5) 全部端点超时返回 504 + XIFAN_SEARCH_TIMEOUT + 「稀饭搜索超时」
  seen.length = 0
  mode = 'all-timeout'
  const resTimeout = await postSearch(cookie1, '来自深渊')
  assert.equal(resTimeout.status, 504)
  const timeoutBody = await resTimeout.json()
  assert.equal(timeoutBody.code, 'XIFAN_SEARCH_TIMEOUT')
  assert.equal(timeoutBody.error, '稀饭搜索超时')
  assert(seen.length >= 2)

  console.log('PASS xifan search route: failover, shared pool, 429/503 no-retry, client abort, 504 timeout')
} finally {
  globalThis.fetch = realFetch
  AbortSignal.timeout = realTimeout
  db.close()
}
