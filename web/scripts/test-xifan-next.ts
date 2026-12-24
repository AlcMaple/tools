import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  NextClient,
  NextEndpointPool,
  NextError,
  NEXT_API,
  NEXT_API_ORIGINS,
  NEXT_ORIGIN,
  NEXT_PUBLIC_KEY,
  nextAnimeId,
  nextPage,
  normalizeApiOrigin,
  parseEndpointTxt,
  parseNextDetail,
  type NextAuth,
  type NextResponse,
  type NextTransport,
} from '../shared/xifan-next'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/xifan-next.json', import.meta.url), 'utf8'))
function html(data: unknown): string {
  const flight = `1:${JSON.stringify(['$', 'section', null, data])}\n`
  return [flight.slice(0, 91), flight.slice(91)].map(s => `<script>self.__next_f.push(${JSON.stringify([1, s])})</script>`).join('')
}
const detailHtml = html(fixture.detail)
const detail = parseNextDetail(detailHtml, 3412)
assert.equal(detail.title, 'LV999的村民')
assert.deepEqual(detail.sources.map(s => s.id), [4, 1, 2])
assert.equal(nextPage(detail, 2, 4), `${NEXT_ORIGIN}/anime/3412/play/121198?source=xfxf1`)
assert.equal(nextAnimeId(`${NEXT_ORIGIN}/anime/3412`), 3412)
assert.throws(() => nextAnimeId('https://anime.xifanacg.com/watch/3535/1/1.html'), /重新搜索/)
assert.throws(() => nextAnimeId('https://evil.test/anime/3412'))
assert.throws(() => parseNextDetail(detailHtml, 999))
const missing = structuredClone(fixture.detail)
missing.sources[1].episodes.splice(0, 1)
assert.equal(parseNextDetail(html(missing), 3412).sources[1].episodes[0].number, 2)
assert.throws(() => nextPage(parseNextDetail(html(missing), 3412), 1, 1), /尚未提供/)
const special = structuredClone(fixture.detail)
special.sources[0].episodes.push({ id: 999999, kind: 'special', episode_number: 0, title: 'OVA' })
assert.equal(parseNextDetail(html(special), 3412).sources[0].episodes.at(-1)?.number, 13)

const calls: { url: string; headers: Record<string, string>; body?: string }[] = []
const transport: NextTransport = async (url, _method, headers, body) => {
  calls.push({ url, headers, body })
  if (url.endsWith('/anime/3412')) return { status: 200, body: detailHtml }
  if (url.endsWith('/schedule')) return { status: 200, body: html({ schedule: fixture.schedule }) }
  if (url.endsWith('/search_animes')) return { status: 200, body: JSON.stringify(fixture.search) }
  if (url.endsWith('/issue-web-playback')) return { status: 200, body: JSON.stringify(fixture.playback) }
  throw new Error(`unexpected request ${url}`)
}
const client = new NextClient(transport, async () => null, async () => {})
assert.equal((await client.search('花织'))[0].id, 3393)
assert.equal((await client.schedule())[0].day, 1)
await Promise.all([client.detail(3412), client.detail(3412)])
assert.equal(calls.filter(c => c.url.endsWith('/anime/3412')).length, 1)
const media = await client.playback(3412, 1, 4)
assert.equal(media.url, 'https://apn.moedot.net/d/wo/2607/LV01.mp4')
assert.deepEqual(JSON.parse(calls.at(-1)!.body!), { action: 'fallback', episode_id: 121197, source_id: 4 })
assert(calls.filter(c => c.url.startsWith(NEXT_API)).every(c => c.headers.apikey === NEXT_PUBLIC_KEY && !c.headers.Authorization))
for (const status of [401, 403, 429, 503]) {
  let count = 0
  const bad = new NextClient(async () => { count++; return { status, body: JSON.stringify({ error: status === 429 ? 'rate_limited' : 'upstream_error' }), retryAfter: '60' } }, async () => null, async () => {})
  await assert.rejects(bad.search('花织'), (e: unknown) => e instanceof NextError && e.status === status)
  assert.equal(count, 1)
}
let pageCount = 0
const paged = new NextClient(async () => {
  pageCount++
  return { status: 200, body: JSON.stringify([{ ...fixture.search[0], id: pageCount, total_count: 2 }]) }
}, async () => null, async () => {})
assert.deepEqual((await paged.search('番')).map(h => h.id), [1, 2])

let auth: NextAuth | null = { access_token: 'old', refresh_token: 'refresh', expires_at: 0 }
const fresh: NextAuth = { access_token: 'new', refresh_token: 'new-refresh', expires_at: Date.now() / 1000 + 3600 }
let refreshCount = 0
const authClient = new NextClient(async (url, _method, headers) => {
  if (url.includes('grant_type=refresh_token')) { refreshCount++; return { status: 200, body: JSON.stringify(fresh) } }
  if (url.endsWith('/auth/v1/user')) { assert.equal(headers.Authorization, 'Bearer new'); return { status: 200, body: '{"id":"user-a"}' } }
  if (url.includes('/logout')) return { status: 204, body: '' }
  return transport(url, 'GET', headers)
}, async () => auth, async value => { auth = value })
await Promise.all([authClient.auth(), authClient.auth()])
assert.equal(refreshCount, 1)
assert.equal(await authClient.status(), true)
await authClient.detail(3412)
assert(calls.at(-1)!.headers.Cookie.includes('sb-rzmsnqblptbceicadbyd-auth-token'))
await authClient.logout()
assert.equal(auth, null)
let completeLogin: (value: NextResponse) => void = () => {}
const raced = new NextClient(async () => new Promise(resolve => { completeLogin = resolve }), async () => null, async value => { auth = value })
const pending = raced.login('fixture@example.test', 'fixture')
await raced.logout()
completeLogin({ status: 200, body: JSON.stringify(fresh) })
await assert.rejects(pending, /状态已改变/)
assert.equal(auth, null)

// 多端点容灾、DNS TXT 校验、只读故障切换、非幂等单次尝试与状态码零重试
assert.equal(normalizeApiOrigin('api.xifanacg.com'), 'https://api.xifanacg.com')
assert.equal(normalizeApiOrigin('https://api.xifanacg.com/'), 'https://api.xifanacg.com')
assert.equal(normalizeApiOrigin('http://api.xifanacg.com'), null)
assert.equal(normalizeApiOrigin('https://api.xifanacg.com/path'), null)
assert.equal(normalizeApiOrigin('https://user:pass@api.xifanacg.com'), null)
assert.deepEqual(
  parseEndpointTxt({
    Answer: [
      { data: '"v1|api.xifanacg.com|rzmsnqblptbceicadbyd.galentwww.cn|https://evil.example"' },
      { data: '"v2|ignored.xifanacg.com"' },
    ],
  }),
  ['https://api.xifanacg.com', 'https://rzmsnqblptbceicadbyd.galentwww.cn', 'https://evil.example'],
)

// 1) 主端点超时挂起 + 部分备用端点证书错误 → 自动切到可用备用端点，后续搜索与签发直接复用该备用端点；冷却到期后回切主端点
let now = 1_000_000
const failoverPool = new NextEndpointPool({
  origins: NEXT_API_ORIGINS,
  cooldownMs: 60_000,
  now: () => now,
})
const failoverHosts: string[] = []
let primaryHealthy = false
const failoverClient = new NextClient(
  async (url, _method, headers, _body, signal) => {
    const u = new URL(url)
    if (u.origin === NEXT_ORIGIN) return { status: 200, body: detailHtml }
    assert.equal(headers.apikey, NEXT_PUBLIC_KEY)
    failoverHosts.push(u.origin)
    if (u.origin === NEXT_API && !primaryHealthy) {
      return new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('missing abort')), 2000)
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
      })
    }
    if (u.origin === 'https://supa.xifanacg.com' || u.origin === 'https://api2.xifandm.net') {
      throw new Error('certificate has expired')
    }
    if (u.pathname.endsWith('/search_animes')) {
      return {
        status: 200,
        body: JSON.stringify([{
          id: 1718,
          title: '来自深渊 烈日的黄金乡',
          cover_url: 'https://img2.moedot.net/cover.jpg',
          release_year: 2022,
          current_episodes: 12,
          is_finished: true,
          anime_type: { id: 2, name: '完结旧番' },
          total_count: 1,
        }]),
      }
    }
    if (u.pathname.endsWith('/issue-web-playback')) {
      return { status: 200, body: JSON.stringify(fixture.playback) }
    }
    throw new Error(`unexpected ${url}`)
  },
  async () => null,
  async () => {},
  { pool: failoverPool, readAttemptTimeoutMs: 60, totalReadTimeoutMs: 1000 },
)
const hits = await failoverClient.search('来自深渊 烈日的黄金乡')
assert.equal(hits.length, 1)
assert.equal(hits[0].id, 1718)
assert.equal(hits[0].episode, '全 12 集')
assert.equal(hits[0].area, '完结旧番')
assert.deepEqual(failoverHosts, [NEXT_API, 'https://rzmsnqblptbceicadbyd.galentwww.cn'])

// 冷却期内，后续搜索和播放签发直接命中已验证健康的备用节点，不再卡主域名
failoverHosts.length = 0
await failoverClient.search('来自深渊')
await failoverClient.playback(3412, 1, 4)
assert.deepEqual(failoverHosts, [
  'https://rzmsnqblptbceicadbyd.galentwww.cn',
  'https://rzmsnqblptbceicadbyd.galentwww.cn',
])

// 冷却到期后自动尝试回切主域名
now += 61_000
primaryHealthy = true
failoverHosts.length = 0
await failoverClient.search('来自深渊')
assert.deepEqual(failoverHosts, [NEXT_API])

// 2) 非幂等签发接口单次内绝不自动重试，但传输失败后会轮换端点供下次手动重试切换
let playbackAttempts = 0
const playbackHosts: string[] = []
const playbackPool = new NextEndpointPool({
  origins: [NEXT_API, 'https://rzmsnqblptbceicadbyd.galentwww.cn'],
  cooldownMs: 60_000,
})
const playbackClient = new NextClient(
  async (url) => {
    const u = new URL(url)
    if (u.origin === NEXT_ORIGIN) return { status: 200, body: detailHtml }
    playbackAttempts++
    playbackHosts.push(u.origin)
    if (u.origin === NEXT_API) throw new Error('ECONNRESET')
    return { status: 200, body: JSON.stringify(fixture.playback) }
  },
  async () => null,
  async () => {},
  { pool: playbackPool },
)
await assert.rejects(playbackClient.playback(3412, 1, 4), /ECONNRESET/)
assert.equal(playbackAttempts, 1)
const recovered = await playbackClient.playback(3412, 1, 4)
assert.equal(recovered.url, 'https://apn.moedot.net/d/wo/2607/LV01.mp4')
assert.deepEqual(playbackHosts, [NEXT_API, 'https://rzmsnqblptbceicadbyd.galentwww.cn'])

// 3) 全部内置节点都传输失败时按需查 TXT 发现新节点，且严格拦截未授权域名
let discoverCalls = 0
const discoveredOriginsTried: string[] = []
const discoverPool = new NextEndpointPool({
  origins: [NEXT_API, 'https://supa.xifanacg.com'],
  discover: async () => {
    discoverCalls++
    return ['https://evil.example', 'https://xifanacg.com.evil.example', 'https://api3.xifanacg.com']
  },
})
const discoverClient = new NextClient(
  async (url) => {
    const origin = new URL(url).origin
    discoveredOriginsTried.push(origin)
    if (origin === 'https://api3.xifanacg.com') return { status: 200, body: JSON.stringify(fixture.search) }
    throw new Error('connect ETIMEDOUT')
  },
  async () => null,
  async () => {},
  { pool: discoverPool, readAttemptTimeoutMs: 60, totalReadTimeoutMs: 1000 },
)
assert.equal((await discoverClient.search('花织'))[0].id, 3393)
assert.equal(discoverCalls, 1)
assert.deepEqual(discoveredOriginsTried, [NEXT_API, 'https://supa.xifanacg.com', 'https://api3.xifanacg.com'])
assert.equal(discoverPool.has('https://evil.example'), false)
assert.equal(discoverPool.has('https://xifanacg.com.evil.example'), false)

// 4) 全部节点均超时 → 抛出 504 XIFAN_SEARCH_TIMEOUT「稀饭搜索超时」；本地限流或调用方取消不触发跨节点重试
const allTimeoutClient = new NextClient(
  async (_url, _method, _headers, _body, signal) => new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('missing abort')), 2000)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  }),
  async () => null,
  async () => {},
  {
    pool: new NextEndpointPool({ origins: [NEXT_API, 'https://rzmsnqblptbceicadbyd.galentwww.cn'] }),
    readAttemptTimeoutMs: 40,
    totalReadTimeoutMs: 120,
  },
)
await assert.rejects(
  allTimeoutClient.search('来自深渊'),
  (e: unknown) => e instanceof NextError && e.status === 504 && e.code === 'XIFAN_SEARCH_TIMEOUT' && e.message === '稀饭搜索超时',
)

let localGuardCount = 0
const localGuardClient = new NextClient(
  async () => {
    localGuardCount++
    const err = new Error('稀饭操作过于频繁，请稍后再试')
    err.name = 'XifanLocalRateLimitError'
    throw err
  },
  async () => null,
  async () => {},
)
await assert.rejects(localGuardClient.search('来自深渊'), /过于频繁/)
assert.equal(localGuardCount, 1)

// 5) 搜索总数超上限在第 1 页立即拦截，不再白翻 20 页
let hugeCalls = 0
const hugeClient = new NextClient(
  async () => {
    hugeCalls++
    return { status: 200, body: JSON.stringify([{ ...fixture.search[0], total_count: 2884 }]) }
  },
  async () => null,
  async () => {},
)
await assert.rejects(hugeClient.search('的'), /结果过多/)
assert.equal(hugeCalls, 1)

console.log('PASS: 新站搜索/分页/多端点容灾/TXT白名单、分片详情、稳定线路与剧集ID、缺集/OVA、周表、播放地址、旧编号拒绝、单飞、401/403/429/503不重试、刷新/退出竞态')
