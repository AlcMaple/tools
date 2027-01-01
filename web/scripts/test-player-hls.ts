import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { PLAY_PAGE } from '../server/player/page'

const script = PLAY_PAGE.slice(PLAY_PAGE.lastIndexOf('(function(){\n  var $'), PLAY_PAGE.lastIndexOf('</script>'))
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function page() {
  const nodes = new Map<string, ReturnType<typeof element>>()
  function element() {
    return { textContent: '', onclick: () => {}, classList: { add(){}, remove(){}, toggle(){} } }
  }
  function get(id: string) {
    if (!nodes.has(id)) nodes.set(id, element())
    return nodes.get(id)!
  }
  const requests: MockLoader[] = [], events: string[] = [], checks: AbortSignal[] = []
  const timers = new Map<number, () => void>()
  const logs: string[] = []
  const navigator = { onLine: true }
  const video = Object.assign(new EventTarget(), {
    currentTime: 644, paused: false, readyState: 4, networkState: 2,
    buffered: { length: 1, start: () => 600, end: () => 665 },
    pause() { this.paused = true },
  })
  const fragments = Array.from({ length: 5 }, (_, i) => ({
    type: 'main', level: 0, sn: 10 + i, cc: 0, duration: 2, url: 'https://fixture.invalid/' + i,
  }))
  const details = { fragments }
  type Result = { data: ArrayBuffer } | { code: number }
  type Callbacks = {
    onTimeout(): void
    onError(res: Result, ctx: unknown, net: unknown, stats: { loaded: number }): void
    onSuccess(res: Result, stats: { loaded: number }): void
  }
  class MockLoader {
    stats = { loaded: 0, aborted: false }
    response = new Headers()
    xhr = Object.assign(new EventTarget(), { status: 0, readyState: 0, getResponseHeader: (key: string) => this.response.get(key) })
    url = ''
    stopped = false
    callbacks!: Callbacks
    constructor(private config: { xhrSetup(xhr: EventTarget): void }) {}
    load(ctx: { url: string }, _cfg: unknown, cbs: Callbacks) {
      this.url = ctx.url
      this.callbacks = cbs
      this.config.xhrSetup(this.xhr)
      requests.push(this)
    }
    headers(status: number, length?: number, type = 'video/mp2t') {
      this.response.set('content-type', type)
      if (length) this.response.set('content-length', String(length))
      Object.assign(this.xhr, { status, readyState: 2 })
      this.xhr.dispatchEvent(new Event('readystatechange'))
    }
    progress(loaded: number) {
      this.stats.loaded = loaded
      this.xhr.readyState = 3
      this.xhr.dispatchEvent(Object.assign(new Event('progress'), { loaded }))
    }
    timeout() {
      this.stats.aborted = true
      this.xhr.status = 0
      this.response = new Headers()
      this.callbacks.onTimeout()
    }
    error(code: number) {
      this.xhr.status = code
      this.response = new Headers()
      this.callbacks.onError({ code }, null, this.xhr, this.stats)
    }
    success(length = 188) {
      const data = new Uint8Array(length)
      data[0] = 0x47
      this.stats.loaded = length
      this.callbacks.onSuccess({ data: data.buffer }, this.stats)
    }
    destroy() { this.stopped = true }
  }
  let timerId = 0, health = 200, now = 1000
  const api = runInNewContext(script.replace(/  boot\(\)\n\}\)\(\)/, `
    slog = function(line){ logs.push(line) }
    cur = { source: 1, kind: 'hls', url: 'https://fixture.invalid/list', viaServer:true }
    art = { video: video, loading:{} }
    hls = { levels: [{ details: details }], startLoad: function(t){ events.push('start '+t) },
      stopLoad: function(){ events.push('stop') }, destroy: function(){ events.push('destroy') } }
    mount = function(pl, t, playing){ events.push('mount '+pl.source+' '+t+' '+playing) }
    var Loader = fragmentLoader(generation)
    return {
      load: function(i, options){
        var l = new Loader({ xhrSetup:function(){} }), f = details.fragments[i]
        l.load(Object.assign({ frag:f, url:f.url }, options), {}, {
          onProgress:function(stats){events.push('progress '+stats.loaded)},
          onSuccess:function(){events.push('success '+f.sn); l.destroy()},
          onError:function(res){events.push('error '+res.code); l.destroy()},
          onTimeout:function(){events.push('timeout'); l.destroy()},
          onAbort:function(){events.push('abort')}
        })
        return l
      },
      fail: function(data){return onMediaError('hls networkError/'+data.details, data)},
      stopSource, holdForNetwork, recover, prepareLocal, mediaUrl, fragmentBusy, speed,
      local: function(){cur.localHash='local'; cur.s='signature'; fragmentFlow=null; dl={hash:'local'}},
      cacheRead: function(xhr){observeCacheRead(xhr, generation)},
      cacheFailed: function(){deadJobs.local={terminal:true,status:429}},
    }
  })()`), {
    URLSearchParams, URL, AbortController, AbortSignal, navigator, location: { search: '' },
    document: { hidden: false, addEventListener(){}, getElementById: get },
    window: { addEventListener(){} }, performance: { now: () => now },
    localStorage: { getItem: (key: string) => key === 'mt-host-blocked' ? JSON.stringify({ 'restricted.invalid': { at: Date.now() } }) : null },
    __PAGE_ARGS__: { src: 'girigiri', ep: 11, id: 'GV27203' }, __PLAYER_SOURCES__: [],
    Hls: { DefaultConfig: { loader: MockLoader } }, video, events, details, logs,
    setTimeout(fn: () => void, delay: number) {
      assert.ok(delay === 20000 || (delay >= 500 && delay <= 1250))
      timers.set(++timerId, fn)
      return timerId
    },
    clearTimeout(id: number) { timers.delete(id) },
    async fetch(url: string, init: RequestInit) {
      assert.equal(url, '/api/health?playback=1')
      checks.push(init.signal!)
      return Response.json({}, { status: health })
    },
  })
  return { api, logs, video, get, requests, events, checks, navigator, details, timers,
    advance(ms: number) { now += ms },
    setHealth(status: number) { health = status },
    async tick() {
      await flush()
      const waiting = [...timers.values()]
      timers.clear()
      waiting.forEach(fn => fn())
    },
  }
}
for (const step of ['stalled', 'steady', 'cancel']) {
  const p = page()
  p.api.load(0)
  const first = p.requests[0]
  first.headers(200, 1880)
  first.progress(188)
  const before = [...p.timers.keys()]
  assert.equal(before.length, 1)
  p.advance(10000)
  assert.ok(p.api.fragmentBusy(), '已经停传的分片不能由慢速切换再取一遍')
  first.progress(376)
  assert.equal(p.timers.size, 1)
  assert.ok(!p.timers.has(before[0]), '有新字节就重新计时')
  assert.ok(!p.api.fragmentBusy(), '正常收包时仍允许观察慢速')
  if (step === 'stalled') {
    await p.tick()
    assert.ok(first.stopped, '补取前先释放原连接')
    assert.equal(p.requests.length, 1)
    await p.tick()
    assert.equal(p.requests.length, 2)
    p.requests[1].headers(200, 1880)
    p.requests[1].success(1880)
    assert.match(p.logs[0], /reason=idle action=check.*progressBytes=376 loaderBytes=376 expected=1880/)
    assert.match(p.logs[1], /action=retry/)
    assert.match(p.logs[2], /attempt=2 reason=complete action=recovered.*loaderBytes=1880/)
    assert.equal(new Set(p.logs.map(line => line.split(' ')[1])).size, 1)
  } else {
    if (step === 'cancel') p.api.stopSource()
    else first.success(1880)
    await p.tick()
    assert.equal(p.requests.length, 1)
    assert.equal(p.checks.length, 0)
  }
  assert.equal(p.timers.size, 0)
}

{
  const p = page()
  assert.equal(p.api.speed(550000), '550 KB/s · 4.40 Mbps')
  assert.equal(p.api.speed(516000), '516 KB/s · 4.13 Mbps')
  assert.equal(p.api.speed(750000), '750 KB/s · 6.00 Mbps')
  assert.equal(p.api.speed(1500000), '1500 KB/s · 12.00 Mbps')
  assert.equal(p.api.speed(100), '<1 KB/s · <0.01 Mbps')
  assert.equal(p.api.speed(0), '0 KB/s · 0.00 Mbps')
  p.api.load(0)
  assert.equal(p.requests.length, 1, '只请求播放器点名的分片')
  assert.ok(p.api.fragmentBusy(), '等待响应时不能自动切线路重发')
  p.requests[0].headers(200)
  p.requests[0].success()
  assert.deepEqual(p.events, ['progress 188', 'success 10'])
  assert.equal(p.requests.length, 1)
  assert.ok(!p.api.fragmentBusy())
}
for (const code of [401, 403, 404, 412, 416, 429, 500, 502, 503, 504]) {
  for (const slowBody of [false, true]) {
    const p = page()
    p.api.load(0)
    p.requests[0].headers(code, 4000)
    p.requests[0].stats.loaded = 2000
    p.navigator.onLine = false
    p.api.holdForNetwork()
    p.navigator.onLine = true
    p.api.recover()
    if (slowBody) p.requests[0].timeout()
    else p.requests[0].error(code)
    await p.tick()
    assert.deepEqual(p.events, ['error ' + code], '慢错误页不可按断流处理')
    assert.equal(p.requests.length, 1)
    assert.equal(p.checks.length, 0)
    assert.ok(p.api.fragmentBusy())
  }
}
for (const scenario of ['zero', 'complete', 'range', 'response206', 'html', 'error-after-headers', 'part', 'upstream']) {
  const p = page()
  p.api.load(0, scenario === 'range' ? { rangeStart: 0, rangeEnd: 188 } : scenario === 'part' ? { part: {} } : {})
  const r = p.requests[0]
  if (scenario === 'upstream') r.response.set('x-upstream-status', '429')
  r.headers(scenario === 'response206' ? 206 : 200, 1880, scenario === 'html' ? 'text/html' : 'video/mp2t')
  r.stats.loaded = scenario === 'zero' ? 0 : scenario === 'complete' ? 1880 : 1234
  if (scenario === 'error-after-headers') r.error(503)
  else r.timeout()
  if (scenario === 'range') assert.match(p.logs[0], /action=stop.*range=0-187.*whole=0/)
  if (scenario === 'upstream') assert.match(p.logs[0], /action=stop.*upstream=429/)
  if (scenario === 'zero') assert.match(p.logs[0], /progressBytes=0 loaderBytes=0 expected=1880 firstMs=- idleMs=-/)
  await p.tick()
  assert.equal(p.requests.length, 1, scenario)
  assert.equal(p.checks.length, 0, scenario)
  assert.equal(p.events.length, 1)
}
{
  const p = page()
  p.api.load(0, { rangeStart: 188, rangeEnd: 376 })
  p.requests[0].headers(206, 188)
  p.requests[0].success()
  assert.deepEqual(p.events, ['progress 188', 'success 10'], '正常范围请求无需补取')
  assert.equal(p.requests.length, 1)
}
for (const scenario of ['timeout', 'disconnect', 'twice', 'then-http', 'then-ts', 'health', 'switch', 'abort', 'offline', 'peer-denied']) {
  const p = page()
  const loader = p.api.load(0)
  const first = p.requests[0]
  first.headers(200, 1742008)
  first.stats.loaded = 12345
  if (scenario === 'health') p.setHealth(503)
  if (scenario === 'timeout') first.timeout()
  else first.error(0)
  assert.ok(p.api.fragmentBusy(), '等待补取时不能自动换线')
  assert.deepEqual(p.events, [])
  await flush()
  if (scenario === 'switch') p.api.stopSource()
  if (scenario === 'abort') loader.abort()
  if (scenario === 'offline') p.navigator.onLine = false
  if (scenario === 'peer-denied') {
    p.api.load(1)
    p.requests[1].headers(429)
    p.requests[1].error(429)
  }
  await p.tick()
  assert.equal(p.checks.length, 1)
  if (['switch','abort','offline','health','peer-denied'].includes(scenario)) {
    assert.equal(p.requests.filter(r => r.url === first.url).length, 1)
    assert.equal(p.timers.size, 0)
    continue
  }
  assert.ok(first.stopped)
  assert.equal(p.requests.length, 2)
  const next = p.requests[1]
  assert.equal(next.url, first.url, '中断后同一地址取片，不改签名')
  assert.equal(next.stats.aborted, false)
  assert.equal(next.stats.loaded, 0)
  if (scenario === 'then-http') {
    next.headers(429)
    next.error(429)
    assert.deepEqual(p.events, ['error 429'])
  } else if (scenario === 'twice' || scenario === 'then-ts') {
    next.headers(200, 1742008)
    if (scenario === 'twice') { next.stats.loaded = 98118; next.timeout() }
    else next.success(189)
    assert.deepEqual(p.events, ['error 0'])
  } else {
    p.video.currentTime = 665.8
    p.video.paused = true
    next.headers(200, 1742008)
    next.success(1742008)
    assert.deepEqual(p.events, ['progress 1742008', 'success 10'])
    assert.equal(p.video.currentTime, 665.8)
    assert.equal(p.video.paused, true)
    assert.ok(!p.api.fragmentBusy())
  }
  await p.tick()
  assert.equal(p.checks.length, 1)
  assert.equal(p.requests.length, 2, '补取中断、限流、坏包不能叠加重试')
}
for (const kind of ['timeout', 'body-timeout', 'partial', 'opaque']) {
  const p = page()
  p.api.load(0)
  const r = p.requests[0]
  if (kind === 'body-timeout' || kind === 'partial') { r.headers(200); r.stats.loaded = 234 }
  if (kind.endsWith('timeout')) r.timeout()
  else r.error(0)
  await p.tick()
  assert.deepEqual(p.events, [kind.endsWith('timeout') ? 'timeout' : 'error 0'])
  assert.equal(p.requests.length, 1, '无法确认原因的请求不能自动重发')
  assert.equal(p.checks.length, 0, '本站连通不代表源站允许重发')
  assert.equal(p.timers.size, 0)
}
for (const step of ['ok', 'twice', 'health', 'delay', 'switch', 'abort']) {
  const p = page()
  const loader = p.api.load(0)
  if (step === 'health') p.setHealth(503)
  p.requests[0].headers(200)
  p.requests[0].success(189)
  assert.deepEqual(p.events, [], '残片不能交给解码器')
  if (step === 'delay' || step === 'abort') await flush()
  if (step === 'switch' || step === 'delay') p.api.stopSource()
  if (step === 'abort') loader.abort()
  await p.tick()
  if (step === 'ok' || step === 'twice') {
    p.requests[1].headers(200)
    p.requests[1].success(step === 'ok' ? 188 : 189)
    await p.tick()
    assert.deepEqual(p.events, step === 'ok' ? ['progress 188', 'success 10'] : ['error 0'])
    assert.equal(p.requests.length, 2, '只允许确认过的 TS 残片补取一次')
  } else {
    assert.equal(p.requests.length, 1)
    if (step === 'health') assert.deepEqual(p.events, ['error 0'])
  }
  assert.ok(p.requests[0].stopped, '主请求必须真正中止')
  if (step === 'switch') assert.ok(p.checks[0].aborted)
  assert.equal(p.timers.size, 0)
}
{
  const p = page()
  const failure = { type: 'networkError', details: 'fragLoadError', frag: {}, response: { code: 502 },
    networkDetails: { readyState: 4, getResponseHeader: () => '429' } }
  await p.api.fail(failure)
  assert.match(p.get('err-text').textContent, /HTTP 429/)
  p.navigator.onLine = false
  p.api.holdForNetwork()
  p.navigator.onLine = true
  p.api.recover()
  await flush()
  assert.deepEqual(p.events, [], '拒绝之后的离线与联网事件不能绕过手动重试')
  p.video.currentTime = 665
  p.video.paused = true
  p.get('err-retry').onclick()
  assert.deepEqual(p.events, ['start 665'], '重试用点击时的进度，保留播放实例和暂停状态')
  const pl = await p.api.prepareLocal({ source: 1, kind: 'hls', s: 'valid', url: 'https://restricted.invalid/index.m3u8' })
  assert.match(p.api.mediaUrl(pl), /^\/api\/player\/hls\?/)
  p.api.local()
  p.api.cacheFailed()
  await p.api.fail({ ...failure, networkDetails: null })
  assert.match(p.get('err-text').textContent, /HTTP 429/)
  assert.deepEqual(p.events, ['start 665'], '本机下载器已经收到限流，不能切回直连')
}
{
  const p = page()
  p.api.local()
  const pending = new EventTarget()
  p.api.cacheRead(pending)
  assert.ok(p.api.fragmentBusy(), '等待本机下载时不能改用中转重发')
  pending.dispatchEvent(new Event('loadend'))
  assert.ok(!p.api.fragmentBusy())
  await p.api.fail({ type: 'networkError', details: 'fragLoadError', frag: {}, response: { code: 504 },
    networkDetails: { readyState: 4, getResponseHeader: (k: string) => k === 'X-Media-Cache-Failure' ? 'timeout' : null } })
  assert.match(p.get('err-text').textContent, /超时/)
  assert.equal(p.checks.length, 0)
  assert.deepEqual(p.events, [])
}
{
  const p = page()
  p.navigator.onLine = false
  p.api.holdForNetwork()
  p.navigator.onLine = true
  p.api.recover()
  await p.api.fail({ type: 'networkError', details: 'fragLoadError', frag: {}, response: { code: 403 } })
  await flush()
  assert.deepEqual(p.events, ['stop'], '连通性检查进行中收到拒绝，不再自动挂载')
  assert.match(p.get('err-text').textContent, /403/)
}
{
  const p = page()
  p.navigator.onLine = false
  await p.api.fail({ type: 'networkError', details: 'fragLoadTimeOut', frag: {} })
  p.api.recover()
  assert.equal(p.checks.length, 0)
  p.navigator.onLine = true
  p.api.recover()
  p.api.recover()
  await flush()
  assert.equal(p.checks.length, 1)
  assert.deepEqual(p.events, ['stop', 'mount 1 644 true'])
}

// 用真实下载队列和取片逻辑，替换浏览器文件系统和时钟
const worker = readFileSync(new URL('../public/media-cache-worker.js', import.meta.url), 'utf8')
for (const problem of ['403', '429', '503', 'partial', 'twice', 'timeout', 'opaque', 'cut', 'cut-twice', 'cut-429', 'unknown-size', 'html']) {
  let attempts = 0
  const messages: { type: string; status?: number; terminal?: boolean }[] = []
  const committed: string[] = []
  const run = runInNewContext(worker + `
    jobDir = async () => ({dir:{async *entries(){}}})
    writeFile = async () => {}
    writeFileAtomic = async (_dir, name) => { committed.push(name) }
    queue.push({kind:'hls',hash:'fixture',url:'https://fixture.invalid/list',par:2,ep:11})
    pump()
  `, {
    AbortController, URL, TextDecoder, TextEncoder, performance, committed, TypeError,
    self: { postMessage: (m: { type: string }) => messages.push(m) },
    BroadcastChannel: class { postMessage(){} },
    navigator: { onLine: true, storage: { estimate: async () => ({}) } },
    setInterval: () => 1, clearInterval(){},
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms >= 20000 && problem !== 'timeout' ? ms : 0), clearTimeout,
    async fetch(url: string, init: RequestInit) {
      const path = new URL(url).pathname
      if (path === '/list') return new Response('#EXTM3U\n#EXTINF:2,\n0.ts\n#EXTINF:2,\n1.ts\n#EXTINF:2,\n2.ts')
      let n = 188
      if (path === '/0.ts') {
        attempts++
        if (problem === 'timeout') return new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('timeout')), { once: true })
        })
        if (problem === 'opaque') throw new TypeError('Failed to fetch')
        if (attempts > 2) return new Response(null, { status: 503 })
        if (['403','429','503'].includes(problem)) return new Response(null, { status: Number(problem) })
        if (problem.startsWith('cut') || problem === 'unknown-size' || problem === 'html') {
          assert.equal(new URL(url).search, '')
          if (attempts === 2 && problem === 'cut-429') return new Response(null, { status: 429 })
          if (attempts === 1 || problem === 'cut-twice') {
            const headers = new Headers({ 'content-type': problem === 'html' ? 'text/html' : 'video/mp2t' })
            if (problem !== 'unknown-size') headers.set('content-length', '188')
            return new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(94))
                setImmediate(() => controller.error(new TypeError('network error')))
              },
            }), { headers })
          }
        } else {
          if (problem === 'twice' || attempts === 1) n++
        }
      }
      const bytes = new Uint8Array(n)
      bytes[0] = 0x47
      return new Response(bytes, { headers: { 'Content-Type': 'video/mp2t' } })
    },
  })
  await run
  const outcome = messages.at(-1)!
  if (problem === 'partial' || problem === 'cut') {
    assert.equal(outcome.type, 'complete')
    assert.equal(committed.filter(name => name === 'r0').length, 1)
  } else {
    assert.equal(outcome.type, 'failed')
    assert.ok(outcome.terminal)
    if (['403','429','503'].includes(problem)) assert.equal(outcome.status, Number(problem))
    if (problem === 'cut-429') assert.equal(outcome.status, 429)
    assert.ok(!committed.includes('r0'))
  }
  assert.equal(attempts, problem === 'partial' || problem === 'twice' || problem.startsWith('cut') ? 2 : 1)
}
console.log('PASS 双单位、HLS 明确断流或残片仅补取一次、HTTP 和不明超时不重发、切集取消、缓存退路、当前进度与断网恢复')
