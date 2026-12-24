const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { readFile, writeFile, mkdtemp, rm } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { extname, join, resolve, sep } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const TOTAL = 30000, SEED = TOTAL - 48, SMALL = 108
const memoryOnly = process.argv.includes('--memory-only')

function item(bgmId) {
  const tags = bgmId % 8 < 4 ? [] : ['奇幻冒险题材', '社团与异世界', '季节限定角色故事', '架空历史推理', '喜剧日常生活', '轻小说改编']
  return {
    bgmId, name: 'Fixture #' + bgmId, nameCn: '样本番剧 #' + bgmId,
    date: '2024-01-01', score: 8, eps: 12, tags, cover: '',
  }
}

async function fixture() {
  const dist = resolve(process.env.CATALOG_WINDOW_DIST || join(__dirname, '../dist'))
  const rows = Array.from({ length: TOTAL }, (_, i) => item(i + 1))
  const requests = []
  const resume = { active: false, owner: 1, removed: new Set(), delayOffset: -1 }
  const paging = { active: false, after: null, trackFailures: 0 }
  const locating = { active: false, reject: false, before: null }
  const visuals = { active: false, reports: [] }
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.webp': 'image/webp' }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const json = (body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)) }
    const path = url.pathname
    if (path === '/api/catalog/performance' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      visuals.reports.push(JSON.parse(Buffer.concat(chunks)))
      res.writeHead(204)
      res.end()
      return
    }
    if (path === '/__catalog-fixture') return json(requests)
    if (path.startsWith('/api/cover/catalog-test/')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' })
      res.end(await readFile(join(__dirname, '../public/favicon-32.png')))
      return
    }
    if (path === '/api/catalog/external-watch') return json({ ids: [] })
    if (path === '/api/catalog') {
      const offset = Number(url.searchParams.get('offset'))
      const limit = Number(url.searchParams.get('limit'))
      const sort = url.searchParams.get('sort')
      if (resume.active || locating.active) {
        const q = url.searchParams.get('q')
        const year = Number(url.searchParams.get('year'))
        const maxEps = Number(url.searchParams.get('maxEps'))
        const finished = url.searchParams.get('finished') === '1'
        const include = JSON.parse(url.searchParams.get('include') || '[]')
        const exclude = JSON.parse(url.searchParams.get('exclude') || '[]')
        const around = JSON.parse(url.searchParams.get('around') || 'null')
        const keyword = url.searchParams.get('locate')
        const picks = keyword === '同名试验' ? [27000, 300] : keyword === '唯一结果' ? [3] : [300]
        const outdated = keyword === '旧版服务'
        const hasMatches = ['同名试验', '唯一结果', '延迟响应'].includes(keyword)
        const list = rows.slice(0, locating.active ? TOTAL : 540).filter(i => !resume.removed.has(i.bgmId) && (!q || i.bgmId % 3 === 0)
          && (keyword === null || outdated || hasMatches && picks.includes(i.bgmId)))
        if (sort === 'date') list.reverse()
        const data = { ready: true, total: list.length, covered: 0, admin: false, genres: ['悬疑', '奇幻', '运动'], planningReady: true }
        const id = around?.find(candidate => list.some(i => i.bgmId === candidate))
        const start = id === undefined ? offset : Math.max(0, Math.min(list.findIndex(i => i.bgmId === id) - Math.floor(limit / 2), list.length - limit))
        requests.push({ sort, q, year, maxEps, finished, include, exclude, around, offset, limit, start, ...(locating.active ? { keyword } : {}) })
        if (around && locating.reject) return json({ error: '定位服务暂不可用' }, 503)
        if (keyword === '延迟响应') await delay(650)
        if (!around && resume.delayOffset === offset) await delay(600)
        if (!around && locating.before?.offset === offset) await locating.before.ready
        return json({
          ...data, ...(keyword && !outdated ? { locate: keyword } : {}),
          position: around ? id === undefined ? null : { id, offset: start } : undefined,
          items: around && id === undefined ? [] : list.slice(start, start + limit).map(item => {
            if (!locating.active || (item.bgmId !== 27000 && item.bgmId !== 300)) return item
            return { ...item, nameCn: '同名试验', date: item.bgmId === 27000 ? '2001-01-02' : '2002-02-01' }
          }),
        })
      }
      requests.push({ sort, offset, limit })
      if (paging.active && offset === 48 && paging.after) {
        await paging.after
        return json({ error: '目录维护中，请稍后再试' }, 503)
      }
      const count = visuals.active ? 720 : paging.active || sort === 'date' ? SMALL : TOTAL
      // 只把已翻过的条目一次注入，避免慢测 624 次网络往返；最后一批仍走正式的自动续载
      const end = !memoryOnly && !paging.active && sort === 'score' && offset === 0 ? SEED : Math.min(count, offset + limit)
      const items = visuals.active
        ? rows.slice(offset, Math.min(end, count)).map(item => ({ ...item, cover: 'https://lain.bgm.tv/catalog-test/poster-' + item.bgmId }))
        : rows.slice(offset, end)
      return json({ ready: true, total: count, items, covered: 0, admin: false, genres: [], planningReady: true })
    }
    const details = /^\/api\/catalog\/(\d+)\/details$/.exec(path)
    if (details) return json({ item: rows[Number(details[1]) - 1], aliases: [], summary: '合成测试简介', summaryStatus: 'available' })
    if (path === '/api/auth/me') {
      // 分页用例需要一次冷读才能触发追番故障，先跑的定位用例会缓存它自己的账号
      const owner = paging.active ? 3 : resume.owner
      return json({ id: owner, username: 'testcatalog' + owner, hasSecurity: true, hasEmail: false, hasPassword: true })
    }
    if (path === '/api/tracks' && paging.active) {
      paging.trackFailures++
      return json({ error: '请求超时，请检查网络后重试' }, 503)
    }
    if (path === '/api/tracks' || path === '/api/tracks/revision') return json({ data: [], rev: 1, viewRev: 1 })
    if (path === '/api/xifan/bindings' || path === '/api/girigiri/bindings') return json({ data: {} })
    if (path === '/api/calendar') return json({ data: [], updatedAt: Date.now(), fromCache: true })
    if (path === '/api/calendar/seasons') return json({ seasons: [] })
    if (path === '/api/announcements/current') return json({ announcement: null })
    if (path === '/api/feedback/context') return json({ unread: 0, admin: false })
    if (path.startsWith('/api/')) return json({ error: '未配置的测试接口' }, 404)
    const file = resolve(dist, '.' + (path === '/' ? '/index.html' : path))
    if (!file.startsWith(dist + sep)) return json({ error: 'invalid fixture path' }, 404)
    try {
      const body = await readFile(file)
      res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' })
      res.end(path === '/' ? body.toString('utf8').replace(/<script async src="https:[^"]+" data-website-id="[^"]+"\s*><\/script>/, '') : body)
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(error)
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  return { origin: 'http://127.0.0.1:' + server.address().port, resume, paging, locating, visuals, requests, close: () => new Promise(ok => { server.close(ok); server.closeAllConnections() }) }
}

function locate(target) {
  const grid = document.querySelector('.catalog-grid')
  if (!grid) return null
  const css = getComputedStyle(grid)
  const columns = css.gridTemplateColumns.split(/\s+/).length
  const heights = css.gridTemplateRows.split(/\s+/).map(parseFloat)
  const gap = parseFloat(css.rowGap)
  const ids = Array.from(grid.children, card => Number(card.querySelector('.poster-title')?.textContent.split('#')[1]))
  // 数百万像素的占位若读成 CSS 字符串会被舍入，足以让同一张卡的转屏误差虚增数像素
  let top = grid.getBoundingClientRect().top + grid.computedStyleMap().get('padding-top').value
  let first = null, selected = null
  for (const [row, height] of heights.entries()) {
    const id = ids[row * columns]
    if (first === null && top + height > 0 && top < innerHeight) first = { id, top }
    if (ids.slice(row * columns, (row + 1) * columns).includes(target)) selected = top
    top += height + gap
  }
  return { first, selected, columns, mounted: ids.length, distinctHeights: new Set(heights).size,
    last: ids.at(-1), y: scrollY, height: document.scrollingElement.scrollHeight }
}

async function browser(fixture, data) {
  const { origin, resume, paging, locating, visuals, requests: recorded } = fixture
  const executable = process.env.CHROME_BIN || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : process.platform === 'win32'
      ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe')
      : 'google-chrome')
  const chrome = spawn(executable, [
    '--headless', '--no-first-run', '--disable-background-networking', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-pipe', '--user-data-dir=' + data,
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })
  let stderr = '', buffer = '', seq = 0
  const pending = new Map()
  chrome.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1500) })
  const closed = new Promise(ok => chrome.once('close', (code, signal) => {
    for (const [id, accept] of pending) accept({ id, error: { message: 'Chrome exited ' + (code ?? signal) + ': ' + stderr } })
    ok()
  }))
  chrome.on('error', error => { stderr += error.message })
  chrome.stdio[3].on('error', error => { stderr += error.message })
  chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    for (let i = buffer.indexOf('\0'); i >= 0; i = buffer.indexOf('\0')) {
      const message = JSON.parse(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
      if (message.id) pending.get(message.id)?.(message)
    }
  })
  const send = (method, params, sessionId) => {
    const id = ++seq
    return new Promise((ok, fail) => {
      const timeout = setTimeout(() => { pending.delete(id); fail(new Error(method + ' timed out: ' + stderr)) }, 20000)
      pending.set(id, message => {
        clearTimeout(timeout)
        pending.delete(id)
        if (message.error) fail(new Error(method + ': ' + message.error.message))
        else ok(message.result)
      })
      chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
    })
  }
  try {
    let targetId, sessionId
    const rpc = (method, params) => send(method, params, sessionId)
    const read = async expression => {
      const response = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
      return response.result.value
    }
    const snap = (id = 0) => read('(' + locate.toString() + ')(' + id + ')')
    const settled = async () => {
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      await delay(100)
    }
    const waitFor = async (probe, name) => {
      const end = Date.now() + 15000
      while (Date.now() < end) {
        if (await probe()) return
        await delay(30)
      }
      throw new Error(name + ': ' + JSON.stringify(await snap()))
    }
    const go = async y => {
      await read('window.scrollTo({top:' + y + ',behavior:"instant"});true')
      await settled()
    }
    const requests = () => read('fetch("/__catalog-fixture").then(r => r.json())')
    const emulation = (width, height) => rpc('Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 3, mobile: true })
    const openCatalog = async (search = '') => {
      ;({ targetId } = await send('Target.createTarget', { url: 'about:blank' }))
      ;({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }))
      await emulation(390, 844)
      await rpc('Emulation.setTouchEmulationEnabled', { enabled: true })
      await rpc('Network.enable')
      await rpc('Network.setBlockedURLs', { urls: ['https://*'] })
      await rpc('Page.navigate', { url: origin + '/' + search })
      await waitFor(() => read('!!document.querySelector(".spine-user")'), 'synthetic login')
      await waitFor(() => read('!document.querySelector(".sp")'), 'opening splash finished')
      if (!resume.active) await read('Object.keys(localStorage).filter(k => k.startsWith("catalog.sort:")).forEach(k => localStorage.removeItem(k));true')
      await read('location.hash="/anime";true')
    }
    const closeTab = () => send('Target.closeTarget', { targetId })
    if (memoryOnly) {
      const memory = async label => {
        await rpc('HeapProfiler.collectGarbage')
        const { usedSize, backingStorageSize } = await rpc('Runtime.getHeapUsage')
        console.log(label, JSON.stringify({ jsHeapBytes: usedSize, backingBytes: backingStorageSize, mounted: (await snap())?.mounted ?? 0 }))
        return usedSize + backingStorageSize
      }
      await openCatalog()
      await waitFor(async () => (await snap())?.mounted > 0, 'first page mounted')
      const first = await memory('first page')
      let expected = 48
      while (expected < TOTAL) {
        await go((await snap()).height)
        await waitFor(() => recorded.some(r => r.offset === expected), 'next real page at ' + expected)
        expected += Math.min(96, TOTAL - expected)
      }
      await waitFor(() => read('!document.querySelector(".catalog-page > .trk-more")'), 'all pages committed')
      await go((await snap()).height)
      assert.equal((await snap()).last, TOTAL)
      const calls = recorded.length
      assert.equal(calls, 1 + Math.ceil((TOTAL - 48) / 96))
      const height = (await snap()).height
      for (const fraction of [.05, .99, .15, .65, .5, .25, .8, 0]) await go(height * fraction)
      assert.equal((await snap()).first.id, 1)
      assert.equal(recorded.length, calls, 'revisiting evicted cards uses no network')
      const full = await memory('30000 items, ' + calls + ' requests')
      await read('location.hash="/history";true')
      await waitFor(() => read('document.body.dataset.page === "history"'), 'catalog unmounted')
      await settled()
      assert.equal(await snap(), null)
      const left = await memory('after leaving')
      assert(left < full, 'leaving the catalog releases the active list')
      // 受控样本只含目录资料，不含图片；预算包括压缩数据的 ArrayBuffer，不能只看 JS 堆
      assert(full - first < 4 * 1024 * 1024, 'catalog growth over first page: ' + (full - first))
      return
    }
    const coversOnly = process.argv.includes('--cover-cache-only')
    if (coversOnly || !process.argv.some(arg => arg.endsWith('-only'))) {
      await openCatalog()
      await waitFor(() => read('!!navigator.serviceWorker.controller'), 'cover worker controls the page')
      const worker = (await send('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url === origin + '/cover-cache-sw.js')
      const workerSession = await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true })
      const inWorker = async expression => {
        const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, workerSession.sessionId)
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
        return result.result.value
      }
      await inWorker(`const originalCacheKeys = Cache.prototype.keys; let coverScans = 0;
        Cache.prototype.keys = function(...args) { if (!args.length) coverScans++; return originalCacheKeys.apply(this, args) }; true`)
      try {
        await read(`(async () => {
          const cache = await caches.open('mt-bgm-cover-v2')
          for (let i = 0; i < 359; i++) await cache.put('/api/cover/catalog-test/seed-' + i, new Response('seed'))
          return true
        })()`)
        for (let i = 0; i < 65; i += 5) {
          const urls = Array.from({ length: 5 }, (_, n) => '/api/cover/catalog-test/new-' + (i + n))
          await read(`Promise.all(${JSON.stringify([...urls, urls[0]])}.map(url => fetch(url).then(r => r.arrayBuffer()))).then(() => true)`)
          await waitFor(() => read(`caches.open('mt-bgm-cover-v2').then(c => Promise.all(${JSON.stringify(urls)}.map(url => c.match(url)))).then(hits => hits.every(Boolean))`), 'cover batch saved')
        }
        const cacheKeys = () => read("caches.open('mt-bgm-cover-v2').then(c => c.keys()).then(keys => keys.map(k => k.url.split('/').pop()))")
        await waitFor(async () => {
          const keys = await cacheKeys()
          return keys.length === 360 && keys.filter(k => k.startsWith('new-')).length === 65
        }, 'parallel cover saves settle at the cache limit')
        assert.deepEqual((await cacheKeys()).filter(k => k.startsWith('seed-')), Array.from({ length: 295 }, (_, i) => 'seed-' + (i + 64)))
        const scans = await inWorker('coverScans')
        assert(scans > 0 && scans < 8, 'full cache scans for 65 new covers: ' + scans)
        console.log('PASS 旧封面缓存接续，并发和重复请求后保留最近 360 张，65 张新封面共枚举 ' + scans + ' 次')
        await inWorker(`const originalPut = Cache.prototype.put, originalClone = Response.prototype.clone;
          let releaseDisk; const copies = new Set(); const disk = new Promise(resolve => { releaseDisk = resolve });
          Cache.prototype.put = async function(...args) { await disk; return originalPut.apply(this, args) };
          Response.prototype.clone = function() { if (this.url.includes('/catalog-test/slow-')) copies.add(this.url); return originalClone.call(this) }; true`)
        try {
          const sizes = await read(`Promise.all(Array.from({ length: 48 }, (_, i) =>
            fetch('/api/cover/catalog-test/slow-' + i).then(r => r.arrayBuffer()).then(b => b.byteLength)))`)
          assert(sizes.every(bytes => bytes > 0), 'all cover responses arrive while storage is blocked')
          assert.equal(await inWorker('copies.size'), 32, 'a stalled disk has a bounded number of pending image bodies')
        } finally {
          await inWorker('Cache.prototype.put = originalPut; Response.prototype.clone = originalClone; releaseDisk(); true')
        }
        await waitFor(async () => {
          const keys = await cacheKeys()
          return keys.length === 360 && keys.filter(k => k.startsWith('slow-')).length === 32
        }, 'cover queue drains after disk recovers')
        console.log('PASS 慢盘积压时 48 张封面均可读取，最多暂留 32 份写入副本')
      } finally {
        await inWorker('Cache.prototype.keys = originalCacheKeys; true')
        await send('Target.detachFromTarget', { sessionId: workerSession.sessionId })
      }
      await closeTab()
      recorded.length = 0
      if (coversOnly) return
    }
    const scrollOnly = process.argv.includes('--cover-scroll-only')
    if (scrollOnly || !process.argv.some(arg => arg.endsWith('-only'))) {
      visuals.active = true
      try {
        await openCatalog('?catalogPerf=1')
        const ready = () => read(`[...document.querySelectorAll('.catalog-cover-trigger')].some(b => b.getBoundingClientRect().top < innerHeight &&
          b.getBoundingClientRect().bottom > 0 && b.querySelector('img')?.naturalWidth)`)
        await waitFor(ready, 'initial visible covers')
        const deferred = await read(`new Promise(resolve => {
          const start = performance.now()
          const move = now => {
            scrollTo({ top: (now - start) * 6, behavior: 'instant' })
            if (now - start < 1500) requestAnimationFrame(move)
            else resolve(document.querySelectorAll('.catalog-cover-trigger .catalog-art[data-state=loading]:not([aria-busy])').length)
          }
          requestAnimationFrame(move)
        })`)
        assert(deferred > 0, 'rapid scroll defers newly mounted covers')
        await waitFor(ready, 'visible images load after stopping')
        assert.equal(await read("document.querySelectorAll('.catalog-cover-trigger .catalog-art[data-state=loading]:not([aria-busy])').length"), 0)
        const slowDeferred = await read(`new Promise(resolve => {
          const start = performance.now(), y = scrollY
          let blanks = 0
          const move = now => {
            scrollTo({ top: y + (now - start) * .55, behavior: 'instant' })
            blanks += document.querySelectorAll('.catalog-cover-trigger .catalog-art[data-state=loading]:not([aria-busy])').length
            if (now - start < 1400) requestAnimationFrame(move)
            else resolve(blanks)
          }
          requestAnimationFrame(move)
        })`)
        assert.equal(slowDeferred, 0, 'normal browsing loads new covers immediately')
        await read('location.hash="/history";true')
        await waitFor(() => visuals.reports.length === 1, 'one diagnostic report on leaving the page')
        const row = visuals.reports[0].samples[0]
        assert(row.scrollPx > 8000 && row.coversLoaded > 0 && row.maxFrameGapMs > 0)
        assert.equal(await read('location.search.includes("catalogPerf")'), false)
        console.log('PASS 快滑暂缓新图、停下补图、慢滑直接加载，专用链接离页上报单份浏览样本')
        await closeTab()
      } finally { visuals.active = false; recorded.length = 0 }
      if (scrollOnly) return
    }
    const fill = (selector, value) => read(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)})
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event("input", { bubbles: true }))
      return true
    })()`)
    if (!process.argv.includes('--resume-only') && !process.argv.includes('--paging-only')) {
      locating.active = true
      let releaseBefore
      try {
        await openCatalog()
        await waitFor(async () => (await snap())?.mounted > 0, 'locate starts with the full catalog')
        await fill('.catalog-toolbar input', '已有番名筛选')
        await read('document.querySelector(".catalog-toolbar .anime-order button:first-child").click();true')
        const summary = 'document.querySelector(".catalog-page .sketch-hero-body p").textContent'
        await waitFor(async () => (await read(summary)) === '搜到 10000 部', 'existing filter and latest order applied')
        const open = () => read('document.querySelector(".catalog-locate-trigger").click();true')
        const search = keyword => fill('.catalog-locate-search input', keyword)
        const matches = 'document.querySelectorAll(".catalog-locate-result")'
        await open()
        assert.equal(await read('document.activeElement.getAttribute("aria-label")'), '要定位的番名')
        const composition = type => read(`document.activeElement.dispatchEvent(new CompositionEvent(${JSON.stringify(type)}, { bubbles: true }));true`)
        await composition('compositionstart')
        await search('mingzhentankena')
        await delay(400)
        assert(!recorded.some(r => r.keyword === 'mingzhentankena'), 'no lookup before the IME commits')
        await composition('compositionend')
        const error = 'document.querySelector(".catalog-locate-status [role=alert]")'
        await search('旧版服务')
        await waitFor(() => read(error + '?.textContent.includes("定位搜索暂不可用")'), 'an old server response must never fill the candidate list')
        assert.equal(await read(matches + '.length'), 0)
        await search('找不到的番')
        await waitFor(() => read('document.querySelector(".catalog-locate-status").textContent.includes("没有匹配")'), 'empty locate result')
        assert.equal(await read(summary), '搜到 10000 部')
        await search('延迟响应')
        await waitFor(() => recorded.some(r => r.keyword === '延迟响应'), 'previous search request starts')
        await search('同名试验')
        await waitFor(() => read(matches + '.length === 2'), 'typing shows two choices without submitting')
        await delay(450)
        assert.deepEqual(await read('Array.from(' + matches + ', item => item.querySelector(".add-hit-title").textContent)'), ['同名试验', '同名试验'])
        assert(await read(matches + '[0].textContent.includes("2002-02-01") && ' + matches + '[1].textContent.includes("2001-01-02")'))
        assert.equal(recorded.filter(r => r.around).length, 0, 'no jump until a choice is made')
        const chosen = matches + '[1].querySelector(".catalog-locate-action")'
        assert.equal(await read(chosen + '.textContent'), '定位')
        locating.reject = true
        await read(chosen + '.click();true')
        await waitFor(() => read(error + '?.textContent.includes("定位服务暂不可用")'), 'failed jump leaves usable choices')
        assert.equal((await snap()).y, 0)
        assert.equal(recorded.filter(r => r.around).length, 1)
        locating.reject = false
        await read(chosen + '.click();true')
        const target = 'document.querySelector(".catalog-grid .poster.is-located")'
        const visible = () => read(`(() => { const card = ${target}; return !!card && card.getBoundingClientRect().bottom > 0 && card.getBoundingClientRect().top < innerHeight })()`)
        await waitFor(visible, 'selected card is visible in the original list')
        await settled()
        assert.equal(await read('!!document.querySelector(".catalog-locate-dialog")'), false)
        assert.equal(await read('document.activeElement === ' + target + '.querySelector(".poster-title")'), true)
        assert(await read('Array.from(' + target + '.parentElement.querySelectorAll(".poster-title")).some(title => title.textContent !== "同名试验")'))
        assert.equal(await read(summary), '搜到 10000 部')
        assert.deepEqual(recorded.filter(r => r.around).map(r => [r.around, r.q, r.sort, r.keyword]), [
          [[27000], '已有番名筛选', 'date', null], [[27000], '已有番名筛选', 'date', null],
        ])
        assert(await read('!!document.querySelector(".catalog-before") && !!document.querySelector(".catalog-page > .trk-more")'))
        assert.equal(await read('document.querySelector(".catalog-toolbar input").value'), '已有番名筛选')

        const beforeOffset = recorded.findLast(r => r.around).start - 48
        locating.before = { offset: beforeOffset, ready: new Promise(resolve => { releaseBefore = resolve }) }
        const beforeCount = recorded.length
        await go((await read('document.querySelector(".catalog-grid").getBoundingClientRect().top + scrollY')) + 380)
        await waitFor(() => recorded.slice(beforeCount).some(r => r.offset === beforeOffset), 'previous page in flight after locate')
        await go(900)
        await read('document.querySelector(".back-to-top").click();true')
        await waitFor(() => read('scrollY === 0'), 'back-to-top initially reaches the heading')
        releaseBefore()
        await waitFor(() => read('!document.querySelector(".catalog-before [role=status]")'), 'previous page is no longer pending')
        await settled()
        assert.equal((await snap()).y, 0, 'late previous page must not pull the viewport away from the heading')
        assert.equal(await read('document.activeElement.matches("main.sheet")'), true)
        assert.equal(await read('document.querySelector(".catalog-grid .poster-title").textContent'), '样本番剧 #30000')
        assert.equal(await read('!!document.querySelector(".catalog-before")'), false)
        assert.equal(await read('document.querySelector(".catalog-toolbar input").value'), '已有番名筛选')
        assert.equal(await read('document.querySelector(".catalog-toolbar .anime-order .on").textContent'), '首播')
        assert.deepEqual(recorded.slice(beforeCount).map(r => r.offset), [beforeOffset], 'return to the cached first page without another request')
        await go((await snap()).height)
        await waitFor(() => recorded.slice(beforeCount + 1).some(r => r.offset === 48), 'paging continues after the restored first page')
        console.log('PASS 定位后回顶复用当前筛选的首批，迟到的前一批不会拉回旧位置，向下仍可续载')
        await closeTab()
        recorded.length = 0
        await openCatalog()
        await waitFor(async () => (await snap())?.mounted > 0, 'the next window starts from the first page')
        await open()
        await search('唯一结果')
        await waitFor(() => read(matches + '.length === 1'), 'a single match still presents a locate action')
        assert.equal((await snap()).y, 0, 'typing never jumps on its own')
        assert.equal(await read('!!' + target), false, 'the card is marked only after choosing Locate')
        await read(matches + '[0].querySelector(".catalog-locate-action").click();true')
        await waitFor(async () => !await read('!!document.querySelector(".catalog-locate-dialog")') && await visible(), 'clicking Locate jumps to the single match')
        assert.equal(recorded.filter(r => r.around).length, 0, 'jumping to a loaded target reuses the window')
        console.log('PASS locate: live candidates, stale and ignored responses, explicit actions, preserved list and continued browsing')
        await closeTab()
      } finally {
        releaseBefore?.()
        locating.before = null
        locating.active = false
        locating.reject = false
        recorded.length = 0
      }
      if (process.argv.includes('--locate-only')) return
    }
    if (!process.argv.includes('--resume-only')) {
      paging.active = true
      let releasePage
      try {
        await openCatalog()
        await waitFor(async () => (await snap())?.mounted > 0 && paging.trackFailures > 0, 'catalog and unavailable tracking status')
        await settled()
        assert.equal(await read('!!document.querySelector(".catalog-page > .form-note.err")'), false)
        const expected = [{ sort: 'score', offset: 0, limit: 48 }]
        assert.deepEqual(await requests(), expected)
        paging.after = new Promise(resolve => { releasePage = resolve })
        const edge = 'document.querySelector(".catalog-page > .trk-more")'
        const gap = edge + '.getBoundingClientRect().top - innerHeight'
        await go((await read(gap + ' + scrollY')) - 1200)
        const batch = { sort: 'score', offset: 48, limit: SMALL - 48 }
        expected.push(batch)
        await waitFor(() => recorded.length === expected.length, 'start loading while still far from the end')
        assert((await read(gap)) > 600, 'next page must start earlier than the old threshold')
        assert.equal(await read(edge + '.querySelector("[role=status]").textContent'), '正在加载更多番剧…')
        await go((await snap()).height)
        const beforeFailure = await snap()
        releasePage()
        await waitFor(() => read(edge + '.querySelector("[role=alert]")?.textContent.includes("目录维护中")'), 'paging error stays at the end')
        assert.equal((await snap()).first.id, beforeFailure.first.id)
        await go(0)
        assert.equal(await read('!!document.querySelector(".catalog-page > .form-note.err")'), false)
        await go((await snap()).height)
        assert.deepEqual(await requests(), expected, 'scrolling through a 503 must never cause an automatic retry')
        paging.after = null
        await read(edge + '.querySelector("button").click();true')
        expected.push(batch)
        await waitFor(() => read('!' + edge), 'manual retry appends all remaining titles')
        await go((await snap()).height)
        assert.equal((await snap()).last, SMALL)
        assert.deepEqual(await requests(), expected)
        console.log('PASS 追番状态超时不占目录提示；下一批提前请求且一次取完；503 原位保留卡片，只在手动重试后恢复')
        await closeTab()
      } finally {
        releasePage?.()
        paging.active = false
        paging.after = null
        recorded.length = 0
      }
      if (process.argv.includes('--paging-only')) return
    }
    if (!process.argv.includes('--resume-only')) {
    await openCatalog()
    await waitFor(async () => (await snap())?.mounted > 0, 'initial scored catalog')
    await settled()
    const initial = await snap()
    assert.equal(initial.columns, 2)
    assert(initial.mounted <= 36, 'MOUNTED_AFTER_SEED=' + initial.mounted)
    assert(initial.height > 3000000, 'virtual spacers must preserve the long document')

    await go(initial.height)
    await waitFor(() => read('!document.querySelector(".catalog-page > .trk-more")'), 'last 48 append at bottom')
    await go((await snap()).height)
    const end = await snap()
    assert.equal(end.last, TOTAL)
    assert(end.mounted <= 36)
    const firstRequests = [{ sort: 'score', offset: 0, limit: 48 }, { sort: 'score', offset: SEED, limit: 48 }]
    assert.deepEqual(await requests(), firstRequests)
    console.log('PASS 30,000 条，末批续载一次，末尾挂载 ' + end.mounted + ' 张卡片')

    await go(end.height * 0.83)
    const deep = await snap()
    assert(deep.first?.id > 20000 && deep.distinctHeights > 1 && deep.mounted <= 36)
    const tap = await read(`(() => {
      const button = document.querySelector('.back-to-top')
      const { x, y, width, height } = button.getBoundingClientRect()
      const find = document.querySelector('.m-find-fab').getBoundingClientRect()
      if (x < innerWidth / 2 || y + height > find.top || button.textContent.trim()) return null
      const point = { x: x + width / 2, y: y + height / 2 }
      return button.contains(document.elementFromPoint(point.x, point.y)) ? point : null
    })()`)
    assert(tap, 'the return icon must be reachable on the right above Find Anime')
    await rpc('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tap] })
    await rpc('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await waitFor(() => read('scrollY === 0 && !document.querySelector(".back-to-top")'), 'return to catalog top')
    await settled()
    assert.equal(await read('document.querySelector(".catalog-grid .poster-title").textContent'), '样本番剧 #1')
    await go(deep.y)
    const returned = await snap()
    assert.equal(returned.first.id, deep.first.id)
    assert(Math.abs(returned.first.top - deep.first.top) <= 1)
    await emulation(844, 390)
    await waitFor(async () => {
      const current = await snap(deep.first.id)
      return current.columns > 2 && current.selected !== null && Math.abs(current.selected - deep.first.top) <= 3
    }, 'resize preserves the measured row and its screen offset')
    const wide = await snap(deep.first.id)
    assert.deepEqual(await requests(), firstRequests)
    console.log('PASS 变高行回滑，转屏 ' + deep.columns + '→' + wide.columns + ' 列，锚定第 ' + deep.first.id + ' 部且目录零重查')

    await read('(() => { const title = Array.from(document.querySelectorAll(".catalog-grid .poster-title")).find(e => e.textContent === "样本番剧 #' + deep.first.id + '"); title.focus({preventScroll:true}); title.click(); return true })()')
    await waitFor(() => read('document.querySelector(".catalog-details[open]")?.textContent.includes("合成测试简介")'), 'deep details')
    await read('document.querySelector(".catalog-details .dlg-close").click();true')
    await settled()
    assert.equal(await read('document.activeElement.textContent'), '样本番剧 #' + deep.first.id)
    assert(Math.abs((await snap()).y - wide.y) <= 1)
    console.log('PASS 深处作品简介关闭后回到原卡片位置与焦点')

    await read('document.activeElement.closest(".poster").querySelector(".poster-watch button").click();true')
    await waitFor(() => read('!!document.querySelector(".dlg-wsrc")'), 'source chooser')
    await go(0)
    assert.equal(await read('!!document.querySelector(".dlg-wsrc")'), true, 'SOURCE_CHOOSER_UNMOUNTED_WITH_CARD')
    assert.equal((await snap(deep.first.id)).selected, null, 'source card really left the mounted window')
    await read('document.querySelector(".dlg-wsrc .dlg-close").click();true')
    await read('Array.from(document.querySelectorAll(".catalog-toolbar .anime-order button")).find(e => e.textContent === "首播").click();true')
    await waitFor(() => read('document.querySelector(".catalog-page .sketch-hero p")?.textContent.includes("共 ' + SMALL + ' 部")'), 'new sort replaces loaded range')
    await emulation(390, 844)
    await settled()
    const sorted = await snap()
    assert(sorted.height < 15000 && sorted.first?.id === 1)
    const sortedRequests = [...firstRequests, { sort: 'date', offset: 0, limit: 48 }]
    assert.deepEqual(await requests(), sortedRequests)
    await go((await snap()).height)
    sortedRequests.push({ sort: 'date', offset: 48, limit: SMALL - 48 })
    await waitFor(() => read('!document.querySelector(".catalog-page > .trk-more")'), 'next batch reaches the end')
    await go((await snap()).height)
    assert.equal((await snap()).last, SMALL)
    assert.deepEqual(await requests(), sortedRequests)
    console.log('PASS 离屏不关闭片源选择；排序后在两次请求内续载到末尾')
    await rpc('Emulation.setDeviceMetricsOverride', { width: 1542, height: 829, deviceScaleFactor: 1, mobile: false })
    await rpc('Emulation.setTouchEmulationEnabled', { enabled: false })
    await go((await snap()).height)
    const desktopIcon = `(() => {
      const button = document.querySelector('.back-to-top')
      const avatar = document.querySelector('.agent-launcher')?.getBoundingClientRect()
      if (!button) return false
      const rect = button.getBoundingClientRect()
      return !button.textContent.trim() && button.getAttribute('aria-label') === '回到顶部' &&
        rect.left > innerWidth / 2 && (!avatar?.width || rect.bottom < avatar.top) &&
        button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
    })()`
    await waitFor(() => read(desktopIcon), 'desktop return icon above the assistant')
    assert.equal(await read("document.querySelector('.spine .sparkle').getAnimations().some(a => a.effect.getTiming().iterations === Infinity)"), false, 'catalog navigation decoration finishes at rest')
    await read('document.querySelector(".agent-intro button")?.click();true')
    assert(await read(desktopIcon), 'desktop return icon after dismissing the assistant hint')
    await rpc('Emulation.clearDeviceMetricsOverride')
    await rpc('Page.bringToFront')
    await go(0)
    const viewport = await read('({ width: innerWidth, gutter: innerWidth - document.documentElement.clientWidth, height: innerHeight })')
    assert.equal(viewport.gutter, 16, 'the page scrollbar must occupy the full drag target')
    const x = viewport.width - 15
    const y = Math.floor(viewport.height / 2)
    await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, x, y: 24 })
    await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x, y })
    await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x, y })
    await waitFor(() => read('scrollY > document.documentElement.scrollHeight / 4'), 'dragging the inner edge of the viewport thumb scrolls the catalog')
    await closeTab()
    }

    resume.active = true
    recorded.length = 0
    await openCatalog()
    const storageKey = 'mapletools-catalog-position-v1:1'
    const position = () => read('localStorage.getItem(' + JSON.stringify(storageKey) + ')')
    const resumeButton = 'document.querySelector(".catalog-resume button")'
    const catalogReady = () => waitFor(async () => (await snap())?.mounted > 0 && await read('document.querySelector(".catalog-grid")?.getAttribute("aria-busy") === "false"'), 'catalog is ready')
    const click = (selector, content) => read(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e => e.textContent.trim() === ${JSON.stringify(content)}).click();true`)
    const swipeUp = async (distance) => {
      // Windows Chrome 可能接受合成滚动手势却不滚动，直接派发视口内的触点
      const touch = (type, y) => rpc('Input.dispatchTouchEvent', {
        type, touchPoints: y === undefined ? [] : [{ x: 190, y }],
      })
      for (let remaining = distance; remaining > 0; remaining -= 560) {
        const end = 700 - Math.min(remaining, 560)
        await touch('touchStart', 700)
        await touch('touchMove', (700 + end) / 2)
        await touch('touchMove', end)
        await delay(100)
        await touch('touchEnd')
      }
      await settled()
    }
    const leave = async () => {
      await read('location.hash="";true')
      await waitFor(() => read('!document.querySelector(".catalog-page")'), 'left the catalog')
    }
    const enter = async () => {
      await read('location.hash="/anime";true')
      await catalogReady()
    }
    const findBookmark = async () => {
      await waitFor(() => read('!!' + resumeButton), 'continue button')
      await settled()
      assert.equal((await snap()).y, 0, 'no automatic jump')
    }
    const tapResume = async () => {
      const point = await read(`(() => {
        const button = ${resumeButton}, rect = button.getBoundingClientRect()
        const point = {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2}
        return button.contains(document.elementFromPoint(point.x, point.y)) ? point : null
      })()`)
      assert(point, 'continue must be visible and tappable without scrolling down')
      await rpc('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
      await rpc('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    const restored = async (id, since) => {
      await findBookmark()
      assert(!recorded.slice(since).some(r => r.around), 'no lookup before clicking continue')
      const count = recorded.length
      await tapResume()
      await waitFor(async () => {
        const view = await snap(id)
        return view?.selected >= 50 && view?.selected <= 90 && await read(`document.activeElement?.textContent === "样本番剧 #${id}"`)
      }, 'target visible below sticky mobile header')
      await settled()
      const calls = recorded.slice(count)
      assert.equal(calls.length, 1, 'restore must not replay the first page or intermediate pages')
      assert(calls[0].start > 48, JSON.stringify(calls))
      return calls[0]
    }
    await catalogReady()
    if (await read('document.querySelector(".catalog-toolbar .anime-order .on").textContent !== "首播"')) await click('.catalog-toolbar .anime-order button', '首播')
    await read('document.querySelector(".catalog-year .dd-trigger").click();true')
    await click('.dd-item', '2024 年')
    await read('document.querySelector(".catalog-length .dd-trigger").click();true')
    await click('.dd-item', '13 集以内')
    const gridTop = () => read('document.querySelector(".catalog-grid").getBoundingClientRect().top')
    const beforeTags = await gridTop()
    await click('.catalog-discovery-suggestions button', '奇幻')
    await catalogReady()
    assert.equal(await gridTop(), beforeTags, 'adding another filter does not open a panel')
    await click('.genre-mode button', '排除')
    await fill('.genre-entry input', '运动')
    await read('document.querySelector(".genre-entry button").click();true')
    await click('.catalog-finished', '已播完')
    await waitFor(() => recorded.some(r => r.sort === 'date' && r.year === 2024 && r.maxEps === 13 && r.finished && r.include[0] === '奇幻' && r.exclude[0] === '运动'), 'filtered request')
    await catalogReady()
    assert.equal(await position(), null)
    for (let i = 0; i < 8; i++) await swipeUp(3900)
    assert(recorded.some(r => r.offset === 48), JSON.stringify(recorded))
    const saved = await position()
    assert(saved, 'TOUCH_ONLY_MUST_SAVE')
    const bookmark = JSON.parse(saved)
    assert.deepEqual(bookmark.filters, { year: 2024, sort: 'date', include: ['奇幻'], exclude: ['运动'], maxEps: 13, finished: true })
    assert(bookmark.ids.length > 1 && bookmark.ids[0] < 440, saved)
    const id = bookmark.ids[0]
    const savedView = await snap(id)
    assert(savedView.selected !== null && savedView.selected > -400 && savedView.selected < 90, JSON.stringify(savedView))
    console.log('PASS 390×844 只滑不点，保存深处作品及筛选，目标 ID ' + id)

    await leave()
    await enter()
    await findBookmark()
    await leave()
    assert.equal(await position(), saved, 'quick visit must not replace the bookmark')
    await enter()
    await fill('.catalog-toolbar input', '临时搜索')
    await waitFor(() => recorded.some(r => r.q === '临时搜索'), 'temporary search started')
    await catalogReady()
    await swipeUp(4600)
    assert.equal(await position(), saved, 'search scrolling must keep the previous bookmark')
    await closeTab()

    const reopened = recorded.length
    await openCatalog()
    await catalogReady()
    await findBookmark()
    assert.equal(await read('document.querySelector(".catalog-toolbar input").value'), '')
    assert.equal(await read('document.querySelector(".catalog-toolbar .anime-order .on").textContent'), '首播')
    if (process.env.CATALOG_RESUME_SCREENSHOT) {
      const shot = await rpc('Page.captureScreenshot', { format: 'png' })
      await writeFile(process.env.CATALOG_RESUME_SCREENSHOT, Buffer.from(shot.data, 'base64'))
    }
    const exact = await restored(id, reopened)
    assert.deepEqual(exact.around, bookmark.ids)
    assert.deepEqual([exact.sort, exact.year, exact.maxEps, exact.finished], ['date', 2024, 13, true])
    assert.deepEqual([exact.include, exact.exclude], [['奇幻'], ['运动']])
    assert.equal(await read('document.querySelector(".catalog-toolbar .anime-order .on").textContent'), '首播')
    assert.equal(await read('document.querySelector(".catalog-finished").getAttribute("aria-pressed")'), 'true')
    assert.deepEqual(await read('Array.from(document.querySelectorAll(".catalog-applied button:not(.link)"), e => e.textContent).slice(0, 2)'), ['奇幻', '排除运动'])
    await leave()
    assert.equal(await position(), saved, 'leave immediately after restore without replacing the bookmark')
    console.log('PASS 误进秒退、临时搜索都保留；关标签重开不自动跳；一键恢复只发一条定位请求；恢复即离开不改书签')

    await closeTab()
    await openCatalog()
    await catalogReady()
    const again = await restored(id, recorded.length)
    resume.delayOffset = again.start - 48
    await go((await read('document.querySelector(".catalog-grid").getBoundingClientRect().top + scrollY')) + 380)
    await waitFor(() => recorded.some(r => !r.around && r.offset === again.start - 48), 'fetch previous page on upward scroll')
    const before = await snap()
    await waitFor(async () => (await snap())?.y > before.y + 300, 'loaded previous rows preserve current view')
    const prepended = await snap()
    assert.equal(prepended.first.id, before.first.id)
    assert(Math.abs(prepended.first.top - before.first.top) <= 2)
    await go(prepended.height)
    await waitFor(() => recorded.some(r => !r.around && r.offset === again.start + 48), 'fetch next page on downward scroll')
    assert.equal(await position(), saved, 'automatic alignment and app scrolling must not replace the bookmark')
    const resumeBackCount = recorded.length
    await read('document.querySelector(".back-to-top").click();true')
    await waitFor(() => read('scrollY === 0 && document.querySelector(".catalog-grid .poster-title")?.textContent === "样本番剧 #540"'), 'load the first page after returning from a resume without cached filters')
    await settled()
    assert.deepEqual(recorded.slice(resumeBackCount).map(r => [r.offset, r.around, r.sort, r.year, r.maxEps, r.finished, r.include, r.exclude]), [
      [0, null, 'date', 2024, 13, true, ['奇幻'], ['运动']],
    ])
    assert.equal(await read('!!document.querySelector(".catalog-before")'), false)
    assert.equal(await position(), saved, 'return to top keeps the saved position')
    await leave()
    console.log('PASS 恢复后双向续载、前插保持位置；无缓存回顶只请求原筛选首批，保留书签')

    resume.removed.add(id)
    await enter()
    await restored(bookmark.ids[1], recorded.length)
    await leave()
    resume.removed = new Set(bookmark.ids)
    await enter()
    await findBookmark()
    await tapResume()
    await waitFor(() => read('document.querySelector(".catalog-resume-note").textContent.includes("找不到上次浏览的位置")'), 'notice if every saved ID is gone')
    assert.equal((await snap()).y, 0)
    assert.equal(await position(), saved)
    await closeTab()
    resume.owner = 2
    await openCatalog()
    await catalogReady()
    await settled()
    assert.equal(await read('!!' + resumeButton), false, 'ACCOUNT_2_MUST_NOT_SEE_ACCOUNT_1_BOOKMARK')
    await swipeUp(4500)
    assert(await read('localStorage.getItem("mapletools-catalog-position-v1:2")'), 'account 2 writes its own slot')
    assert.equal(await position(), saved)
    await closeTab()
    resume.owner = 1
    resume.removed.clear()
    await openCatalog()
    await catalogReady()
    await findBookmark()
    console.log('PASS 目标移除时继续同屏下一部；都移除时提示；同浏览器换账号互不显示或覆盖')
    await restored(id, recorded.length)
    await swipeUp(1250)
    const advanced = JSON.parse(await position())
    assert(advanced.ids[0] < id, JSON.stringify(advanced))
    assert.deepEqual(advanced.filters, bookmark.filters)
    console.log('PASS 恢复后真正继续滑动会更新书签')
  } finally {
    chrome.kill('SIGTERM')
    await closed
  }
}

async function run() {
  const data = await mkdtemp(join(tmpdir(), 'catalog-window-chrome-'))
  const server = await fixture()
  try {
    await browser(server, data)
  } finally {
    await server.close()
    await rm(data, { recursive: true, force: true })
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
