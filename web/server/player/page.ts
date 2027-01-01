// 新播放页模板。视觉沿用「纱雾画稿」设计系统（web/public/styles/sketch-*.css），布局照旧页；
// 播放器换成 ArtPlayer，页面脚本只做三件事：拿地址 → 喂给播放器 → 出错时把原因和「重试」摆出来。
//
// 从旧页带过来的、已验证的坑（详见 docs/design/播放页重写方案.md 第四节）：
//   - CSP：不能写内联 style= 属性，状态切换只用 classList；脚本 / <style> 要 nonce；依赖全部自托管
//   - ArtPlayer 靠 style= 属性和运行时 <style> 布局，发不了 nonce：本页 style-src 放开 'unsafe-inline'（见 security.ts），脚本仍只认 nonce
//   - Referrer-Policy: no-referrer；<video> 不加 crossorigin
//   - iOS Chrome：innerHeight 比实际绘制区矮，手机布局按 100lvh；固定元素别用 env()
//   - 首播交给用户手势，不自动 play；断网只记位置，online 后同线路恢复一次，不换线
//   - 控制栏换集复用播放器，先取消上一集的媒体请求
import { statsStyle, statsMarkup, statsScript } from './stats'
import { fragmentScript } from './hls-fragments'
import { PLAYBACK_BEACON } from '../agent/playback-beacon'

export const PLAY_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>继续看</title>
<script nonce="__CSP_NONCE__">window.__PLAYER_MONITOR__ = __MONITOR_CONFIG__</script>
<script src="/api/player/vendor/monitor.js"></script>
<script src="/api/player/vendor/hls.js"></script>
<script src="/api/player/vendor/artplayer.js"></script>
<link rel="stylesheet" href="/styles/sketch-tokens.css">
<link rel="stylesheet" href="/styles/sketch-ui.css">
<style nonce="__CSP_NONCE__">
  .player-scroll { min-height: 100% }
  .sheet-wrap { max-width: 1080px; margin: 0 auto; padding: 24px 20px 60px; position: relative; z-index: 1 }
  @media (max-width: 960px) {
    html, body { width: 100%; height: 100%; height: 100lvh; min-height: 0; overflow: hidden }
    body { position: relative }
    .player-scroll { position: absolute; inset: 0; width: 100%; height: auto; min-height: 0; overflow-y: auto; overscroll-behavior-y: contain; -webkit-overflow-scrolling: touch }
    .player-scroll .sheet-wrap { min-height: 100%; padding-bottom: calc(60px + 100lvh - 100svh) }
  }
  .player-frame { position: relative; aspect-ratio: 16/9; background: #000; border: 1.5px solid var(--line-strong); border-radius: var(--r-card); overflow: hidden; box-shadow: var(--shadow-1) }
  #art { position: absolute; inset: 0 }
  .ep-badge-pill { display: inline-flex; align-items: center; font-family: var(--font-hand); font-size: 14px; color: var(--teal); background: var(--teal-wash); border: 1.5px solid var(--teal-line); border-radius: var(--r-pill); padding: 2px 12px; font-variant-numeric: tabular-nums }
  #err { display: none; align-items: center; gap: 12px; margin: 16px 0; padding: 10px 14px; border-radius: var(--r-card); font-size: 13px; font-weight: 600; background: var(--sakura-wash); border: 1.5px solid var(--sakura); color: #923d49 }
  #err.show { display: flex }
  #buf { display: none; margin-top: 8px; font-size: 12px; color: var(--ink-faint); font-variant-numeric: tabular-nums }
  #buf.show { display: block }
  #err-text { min-width: 0; flex: 1 }
  #err-retry, #auth-link { display: none }
  #err-retry.show, #auth-link.show { display: inline-flex }
  .src-seg > button.unbound { color: var(--ink-faint); border: 1.5px dashed var(--line); border-radius: var(--r-pill) }
  .lines-list { display: flex; flex-direction: column; gap: 10px; margin-top: 14px }
  .hd-row { align-items: flex-end }
  .player-title { font-size: 24px }
  .section-title { font-size: 18px }
  .icon-sprite { display: none }
  .ep-good-note { display: none; align-items: flex-start; gap: 8px; margin-top: 14px; padding: 10px 14px; border-radius: var(--r-card); background: var(--gold-hl); border: 1.5px solid var(--gold); color: #6b5416; font-size: 13px; line-height: 1.6 }
  .ep-good-note.show { display: flex }
  .journal-row { position: relative; display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 12px; padding-bottom: 24px }
  .journal-row[hidden] { display: none }
  #journal-status { color: var(--ink-sub); font-size: 12px }
  #journal-message { position: absolute; left: 0; bottom: 0; width: max-content; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--ink-sub) }
  .ep-good-note::before { content: '★'; flex: none; margin-top: 1px; color: var(--gold) }
/* 控件隐藏时 ArtPlayer 只把底栏调成透明，进度条和按钮仍接收点击：刚开播想点全屏时控件刚好收起，
   一点就误跳了进度。收起时整条底栏不接点击，点画面先唤出控件 */
.art-video-player:not(.art-control-show):not(.art-hover) .art-bottom .art-progress,
.art-video-player:not(.art-control-show):not(.art-hover) .art-bottom .art-controls { pointer-events: none; }
.art-video-player .art-controls .art-control.next-off { display: none; }
.ep-cell.named { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; padding: 0 6px; font-size: 13px; line-height: 44px; }
${statsStyle}
</style>
</head>
<body data-page="player">
<div class="player-scroll">
<div class="sheet-wrap">
  <div class="spread">
  <a class="btn btn-sm btn-ghost" href="/#/tracks">
    <svg class="ic ic-sm"><use href="#i-back"></use></svg>回到我的追番
  </a>
  <button class="btn btn-sm btn-ghost" id="ps-toggle" aria-expanded="false" aria-controls="ps-mini ps-detail"><svg class="ic ic-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19V9m6 10V4m6 15v-7m5 7H2"/></svg>播放统计</button>
  </div>
  <div class="spread hd-row mt16">
    <div>
      <h1 class="title-sketch player-title" id="ttl">继续看</h1>
      <p class="muted small mt8"><span class="ep-badge-pill font-hand" id="epbadge">EP</span></p>
    </div>
    <div class="seg src-seg" id="sources"></div>
  </div>
  <div class="ep-good-note" id="epgood"></div>
  <div class="journal-row" id="journal" hidden>
    <button type="button" class="btn btn-sm" id="journal-save" disabled>记到手帐</button>
    <button type="button" class="btn btn-sm btn-ghost" id="journal-read">重新读取手帐</button>
    <span id="journal-status"></span>
    <span id="journal-message" role="status" aria-live="polite"></span>
  </div>
  <div class="player-frame mt16"><div id="art"></div></div>
  ${statsMarkup}
  <div id="buf" aria-live="polite"></div>
  <div id="err" role="alert" aria-live="polite">
    <span id="err-text"></span>
    <a class="btn btn-sm" href="/#/feedback?from=player" target="_blank" rel="noopener">反馈此问题</a>
    <button id="err-retry" class="btn btn-sm">重试</button>
    <a id="auth-link" class="btn btn-sm btn-ghost" href="/#/settings/xifan" target="_blank" rel="noopener">去登录</a>
  </div>
  <div class="spread mt24"><h2 class="title-sketch section-title">选集</h2></div>
  <div class="ep-grid mt16" id="eps"></div>
  <h2 class="title-sketch section-title mt24">线路</h2>
  <div class="lines-list" id="lines"></div>
</div>
</div>
<svg class="icon-sprite" aria-hidden="true"><symbol id="i-back" viewBox="0 0 24 24"><path d="M14.5 5.5L8 12l6.5 6.5"/></symbol></svg>
<script nonce="__CSP_NONCE__">
(function(){
  var $ = function(id){ return document.getElementById(id) }
  var ARGS = __PAGE_ARGS__
  var sourceOptions = __PLAYER_SOURCES__
  var src = ARGS.src, id = ARGS.id, ep = ARGS.ep, bgmId = ARGS.bgmId, epOffset = ARGS.epOffset || 0
${PLAYBACK_BEACON}
  agentReport('page_ready', 'ep ' + ep)

  // ——— 日志：面包屑 + 带胶片上报 + 回终端 ———
  var TAPE_MAX = 30, tape = [], tapeTimer = null, tapeAt = 0
  var offlineFragments = []
  window.addEventListener('online', function(){
    offlineFragments.splice(0).forEach(function(line){ slog(line) })
  })
  function slog(msg, withTape){
    if (!navigator.onLine && String(msg).startsWith('hls-frag ')){
      if (offlineFragments.length >= 8) offlineFragments.shift()
      offlineFragments.push(msg)
      return
    }
    msg = String(msg).replace(/https?:[/][/][^\\s]+/gi, '[url]')
    var reported = false
    try {
      if (window.playerMonitor){
        window.playerMonitor.breadcrumb(msg)
        if (withTape){ window.playerMonitor.report(msg, { tape: tape.slice() }); reported = true }
      }
    } catch (e) {}
    try {
      var payload = withTape && tape.length ? { msg: msg, tape: tape.slice() } : { msg: msg }
      if (reported) payload.sdk = 1
      var body = JSON.stringify(payload)
      if (navigator.sendBeacon) navigator.sendBeacon('/api/player/client-log', new Blob([body], { type: 'application/json' }))
      else fetch('/api/player/client-log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function(){ /* 日志失败不能递归上报 */ })
    } catch (e) {}
  }
  function bufferSnapshot(v){
    var ahead = 0
    for (var i = 0; i < v.buffered.length; i++)
      if (v.buffered.start(i) <= v.currentTime + .05 && v.buffered.end(i) >= v.currentTime) ahead = v.buffered.end(i) - v.currentTime
    return 't=' + (v.currentTime || 0).toFixed(1) + ' ahead=' + ahead.toFixed(1)
  }
  function snapshot(v){
    return bufferSnapshot(v) + ' rs=' + v.readyState + ' ns=' + v.networkState
      + ' err=' + (v.error ? v.error.code : '-') + (v.paused ? ' paused' : '') + (fillRate >= 0 ? ' fill=' + fillRate.toFixed(2) + 'x' : '')
  }
  // 下载速度按「每过 1 秒缓冲区多出几秒画面」算：≥1 才跟得上播放。比 Mbps 直接——不用知道码率，
  // 2026-10-10 iPhone 43 集不起播时 fill≈0.3x（家宽到香港被 cubic 压到 0.6Mbps，开 BBR 后好了）；服务器那边只看得到数据已交给 nginx。
  var fillRate = -1, fillEnd = -1, fillAt = 0
  function sampleFill(v){
    var now = performance.now(), end = v.currentTime + aheadOf(v)
    var full = Number.isFinite(v.duration) && end >= v.duration - 1
    if (!v.paused && !document.hidden && fillEnd >= 0 && !full && !v.seeking && end >= fillEnd && now > fillAt){
      fillRate = (end - fillEnd) / ((now - fillAt) / 1000)
      if (qos){ qos.fillSum += fillRate; qos.fillN++; if (fillRate < 1.2) qos.fillLow++ }
    } else if (full) fillRate = -1
    fillEnd = end; fillAt = now
  }
  function startTape(v){
    if (tapeTimer !== null) clearInterval(tapeTimer)
    tape = []; tapeAt = performance.now()
    fillRate = -1; fillEnd = -1
    tapeTimer = setInterval(function(){
      sampleFill(v)
      tapeEvent('frames=' + frameCount(v) + ' saved=' + (dl ? dl.have.size : '-'), v)
    }, 2000)
  }

  // ——— 状态 ———
  var lines = [], eps = [], cur = null, resolved = {}, art = null, hls = null, emptyLines = {}
  var goodEps = {}, goodNotes = {}, epLabels = {}
  var generation = 0, mediaOwner = new AbortController()
  var offlineAt = null, offlineTime = 0, offlineWasPlaying = false
  var startEp = ep
  var RESUME_KEY = 'player:resume:' + src + ':' + id + ':' + ep
  // iOS 把后台标签页整个回收后浏览器会自己重载：进度和「当时在不在播」先记下，重载后从原地接着。
  function stashResume(){
    try {
      if (!art) return
      var v = art.video, t = v.currentTime || 0
      if (t > 1) sessionStorage.setItem(RESUME_KEY, JSON.stringify({ t: t, playing: !v.paused, at: Date.now() }))
    } catch (e) {}
  }
  function takeResume(){
    try {
      var raw = sessionStorage.getItem(RESUME_KEY)
      sessionStorage.removeItem(RESUME_KEY)
      var r = raw ? JSON.parse(raw) : null
      return r && r.t > 1 && Date.now() - r.at < 6 * 3600 * 1000 ? r : null
    } catch (e) { return null }
  }
  // Girigiri HLS 优先直连；本机已确认直连受限，或播放中直连跟不上时，才走签名中转
  function mediaUrl(pl){
    if (pl.localHash) return '/media-cache/' + pl.localHash + (pl.kind === 'hls' ? '/index.m3u8' : '')
    if (src === 'girigiri' && pl.kind === 'hls' && !pl.viaServer) return pl.url
    return (pl.kind === 'hls' ? '/api/player/hls' : '/api/player/stream') + '?u=' + encodeURIComponent(pl.url) + '&s=' + pl.s
  }
  // ——— 本地缓存：浏览器自己直连源站下整集写进 OPFS，<video> 经 SW 从本地读（public/media-cache-worker.js）———
  // 能不能直连读按源站（host）自动记：第一次碰到的源站先试一次，一个字节都没读到就因 HTTP / 跨域失败的记为不可用，
  // 7 天后再试。apn.moedot.net 跳到的联通网盘见到 Origin 头就 403，就是这样被记下来、继续走服务端。
  // TUNE 只调下载方式（2026-10-30 本机经代理实测），conns = 一片拆成几段 Range 并发，par = HLS 同时拉几片：
  //   play.xfvod.pro  mp4  单连接 20.5Mbps，6 连接合计 14Mbps
  //   ana.girigirilove.com  mp4  单连接 15.1Mbps，6 连接 14.7Mbps
  //   akua.girigirilove.com  HLS  单连接 9.8Mbps，6 连接 8.2Mbps；但一片只有 0.2~2MB、首字节 1.5~4 秒，顺序拉只有约 2Mbps
  //   dl.playxf.top  HLS  单连接 1.5Mbps、6 连接 23.6Mbps，按连接限速，码率约 4.2Mbps
  // 没列的源站 mp4 单连接顺序拉，HLS 同时拉 4 片。
  // SW 没接管本页、浏览器没 OPFS 时完全走原来的方式。本地这条出错就退回原方式，不再碰本地缓存。
  var TUNE = {
    'play.xfvod.pro': { conns: 1, par: 1 },
    'ana.girigirilove.com': { conns: 1, par: 1 },
    'akua.girigirilove.com': { conns: 1, par: 4 },
    'dl.playxf.top': { conns: 6, par: 1 }
  }
  var localOff = false, localComplete = false, cacheWorker = null, cacheTitle = '', nextQueued = false, dl = null, dlBps = 0
  function hostOf(url){ try { return new URL(url).hostname } catch (e) { return '' } }
  function tuneOf(pl){ return TUNE[hostOf(pl.url)] || (pl.kind === 'hls' ? { conns: 1, par: 4 } : { conns: 1, par: 1 }) }

  // ——— 线路速度：全站共享（服务端 line-speed.ts），按源站记、永久保留，只收真实直连下载的字节 ———
  // 播放列表顺带给出各线路的全站速度，新番打开就能排序，不用先解析试探。
  // 「这台设备连不上某源站」只记本机：同一源站有的运营商直连饿死、有的很快（AGENTS.md iPhone 事故）。
  // 它保留 7 天，因为被标记后不会再直连，没有新样本能纠正，换了网络也得有机会再试
  var BLOCK_KEY = 'mt-host-blocked', WEEK = 7 * 86400000, speeds = {}, speedSentAt = 0
  function readStore(k){ try { return JSON.parse(localStorage.getItem(k) || '{}') || {} } catch (e) { return {} } }
  function writeStore(k, o){ try { localStorage.setItem(k, JSON.stringify(o)) } catch (e) {} }
  function blockedHost(host){
    var r = readStore(BLOCK_KEY)[host]
    // 旧版把限流、源站故障、本机空间不足也记成了七天直连受限
    if (r && /HTTP (429|5[0-9][0-9])|QUOTA|^fingerprint /.test(r.why)) return false
    return !!(r && Date.now() - r.at < WEEK)
  }
  function noteSpeed(host, bps){
    // 样本只来自缓存下载器顺带量到的字节；服务端只收登记过的源站
    if (!host || !(bps > 0) || Date.now() - speedSentAt < 4000) return
    speedSentAt = Date.now()
    fetch('/api/player/line-speed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ src: src, host: host, bps: Math.round(bps) }), keepalive: true })
      .then(function(r){ if (!r.ok) slog('line speed rejected ' + host + ' ' + r.status) }, function(e){ slog('line speed post failed ' + (e && e.message)) })
  }
  function noteBlocked(host, why){
    if (!host) return
    var all = readStore(BLOCK_KEY)
    all[host] = { at: Date.now(), why: String(why).slice(0, 80) }
    writeStore(BLOCK_KEY, all)
    slog('host blocked ' + host + ' ' + why)
  }
  function mergeSpeeds(d){ if (d && d.speeds) for (var k in d.speeds) speeds[k] = d.speeds[k] }
  function lineSpeed(source){ return speeds[source] || 0 }
  function rankedLines(except, list){
    return (list || lines).map(function(l, i){ return { source: l.source, bps: lineSpeed(l.source), i: i } })
      .filter(function(x){ return x.source !== except && !(list ? false : emptyLines[x.source]) })
      .sort(function(a, b){ return b.bps - a.bps || a.i - b.i })
  }

  // 设置页的「缓存播放器」开关，默认关：写盘会占用户硬盘，只是加速，关着不影响播放
  function cacheEnabled(){ try { return localStorage.getItem('mt-local-cache') === '1' } catch (e) { return false } }
  // 开关关着时不写盘，只在开播时从源站直连读一小段测一次速，交给全站线路速度；只一次，失败只记日志，不重试
  var probed = {}
  async function probeSpeed(pl){
    var host = hostOf(pl.url)
    if (src !== 'xifan' || pl.kind !== 'mp4' || !host || probed[host] || blockedHost(host) || !navigator.onLine) return
    probed[host] = true
    try {
      var t0 = performance.now(), got = 0
      var r = await fetch(directUrl(pl).toString(), { headers: { Range: 'bytes=0-2097151' }, cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000) })
      if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status)
      var rd = r.body.getReader()
      for (;;){ var c = await rd.read(); if (c.done) break; got += c.value.length }
      var dt = (performance.now() - t0) / 1000
      if (got >= 1048576 && dt > 0) noteSpeed(host, got * 8 / dt)
    } catch (e) { slog('speed probe failed ' + host + ' ' + (e && e.message)) }
  }
  // localOff 只管这一页还要不要从本机播；下一集的预下载不受它影响（退路之后照样往下缓存）
  function localEligible(pl, forNext){
    if (!cacheEnabled()) return false
    if ((localOff && !forNext) || pl.viaServer || (pl.kind !== 'mp4' && pl.kind !== 'hls')) return false
    if (blockedHost(hostOf(pl.url))) return false
    if (!navigator.serviceWorker || !navigator.serviceWorker.controller || !navigator.storage || !navigator.storage.getDirectory) return false
    return typeof Worker !== 'undefined' && !!window.crypto && !!crypto.subtle
  }
  // 官方播放器实际播的是去掉 :8088 的 443（AGENTS.md），身份按 host + 路径，签名换了也认得出同一集。
  function directUrl(pl){
    var u = new URL(pl.url)
    if (u.hostname === 'play.xfvod.pro') u.port = ''
    return u
  }
  async function localJob(pl, n){
    var u = directUrl(pl)
    var key = u.hostname + u.pathname
    var digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(key))
    var hash = Array.from(new Uint8Array(digest)).map(function(b){ return b.toString(16).padStart(2, '0') }).join('')
    var t = tuneOf(pl)
    var moov = pl.kind === 'mp4' && pl.s ? '/api/player/moov?u=' + encodeURIComponent(pl.url) + '&s=' + pl.s : null
    return { hash: hash, key: key, url: u.toString(), kind: pl.kind, conns: t.conns, par: t.par, src: src, id: id, ep: n, bgmId: bgmId || null, title: cacheTitle, moov: moov }
  }
  async function prepareLocal(pl, seed){
    if (src === 'girigiri' && pl.kind === 'hls' && pl.s && blockedHost(hostOf(pl.url))) pl = serverOf(pl)
    if (!cacheEnabled() && !pl.viaServer) void probeSpeed(pl)
    if (!localEligible(pl)){
      cacheSkip = !cacheEnabled() ? '开关未开启' : blockedHost(hostOf(pl.url)) ? '本机此前直连失败' :
        !navigator.serviceWorker || !navigator.serviceWorker.controller ? '本页未接管缓存' :
        localOff ? '已退出本地播放' : pl.viaServer ? '仅支持中转' : '设备或格式不支持'
      slog('cache skipped: '+cacheSkip)
      return pl
    }
    cacheSkip = null
    try {
      var job = await localJob(pl, ep)
      if (seed && seed !== job.hash) job.seed = seed
      return Object.assign({}, pl, { localHash: job.hash, localJob: job })
    } catch (e) { cacheSkip = '准备失败'; slog('local cache skipped ' + (e && e.message)); return pl }
  }

  // ——— 同一个文件：mp4 长度相同，HLS 分片数和每片时长都相同，才算画面完全一致 ———
  // 读不到（走服务端的源站、请求失败）就当不是同一个文件，宁可不切。apn.moedot.net 跳去的网盘对浏览器
  // 一直不回（10-30 实测 20 秒以上才报错），每个请求最多等 4 秒；探测失败不足以判定直连长期不可用
  var prints = {}
  function peek(u, method){
    return fetch(u, { method: method, cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([mediaOwner.signal, AbortSignal.timeout(4000)]) })
  }
  async function fingerprint(pl){
    var k = pl.source + ':' + pl.url
    if (prints[k] !== undefined) return prints[k]
    var fp = null
    try {
      if (blockedHost(hostOf(pl.url))) throw new Error('not direct')
      var u = directUrl(pl).toString()
      if (pl.kind === 'mp4'){
        var h = await peek(u, 'HEAD')
        var len = Number(h.headers.get('content-length'))
        if (h.ok && len > 0) fp = 'mp4:' + len
      } else {
        var text = await (await peek(u, 'GET')).text()
        if (text.indexOf('#EXT-X-STREAM-INF') >= 0){
          var ls = text.split('\\n'), at = ls.findIndex(function(l){ return l.indexOf('#EXT-X-STREAM-INF') === 0 })
          var sub = ls.slice(at + 1).find(function(l){ return l.trim() && l.charAt(0) !== '#' })
          text = await (await peek(new URL(sub.trim(), u).href, 'GET')).text()
        }
        var durs = text.split('\\n').filter(function(l){ return l.indexOf('#EXTINF:') === 0 })
          .map(function(l){ return parseFloat(l.slice(8)).toFixed(3) })
        if (durs.length) fp = 'hls:' + durs.length + ':' + durs.join(',')
      }
    } catch (e) {
      slog('fingerprint failed line=' + pl.source + ' ' + (e && e.message))
    }
    prints[k] = fp
    return fp
  }

  function ensureWorker(){
    if (cacheWorker) return cacheWorker
    cacheWorker = new Worker('/media-cache-worker.js')
    cacheWorker.onmessage = function(e){
      var m = e.data
      if (m.type === 'start' || m.type === 'complete' || m.type === 'failed'){
        var role = nextStat && nextStat.hash === m.hash ? 'next' : thisStat && thisStat.hash === m.hash ? 'current' : null
        if (role) lastCacheStep = role+'-'+m.type
      }
      trackCache(m)
      if (m.type === 'log') slog(m.msg)
      else if (m.type === 'speed'){ noteSpeed(m.host, m.bps); if (cur && cur.localHash === m.hash) dlBps = m.bps }
      else if (m.type === 'start' && cur && cur.localHash === m.hash){
        delete deadJobs[m.hash]
        dl = { hash: m.hash, kind: m.kind, total: m.total, chunk: m.chunk, segs: m.segs, have: new Set(m.have) }
      }
      else if (m.type === 'progress' && dl && dl.hash === m.hash) dl.have.add(m.chunk)
      else if (m.type === 'complete' && cur && cur.localHash === m.hash){ localComplete = true; queueNextEp() }
      else if (m.type === 'complete' && bg && bg.job && bg.job.hash === m.hash){ slog('bg cache ep' + bg.job.ep + ' done'); bg = { job: null, on: false, next: true }; queueNextEp() }
      else if (m.type === 'failed'){
        deadJobs[m.hash] = m
        if (bg && bg.job && bg.job.hash === m.hash){ slog('bg cache ep' + bg.job.ep + ' stopped: ' + m.reason); bg = null }
      }
    }
    try { navigator.storage.persist() } catch (e) {}
    return cacheWorker
  }
  // 调用前播放器已经销毁（mount → destroyPlayer），这里才中止旧下载、开新的，顺序见 AGENTS.md。
  function switchDownload(pl){
    beginTransfer(pl)
    dl = null; dlBps = 0
    // 离线开播的那份没有下载任务、本来就是整集；其余换了线路都要等新的下载器报「下完」
    if (pl.localJob || !pl.localHash) localComplete = false
    if (pl.localJob){ bg = null; ensureWorker().postMessage({ type: 'job', priority: 'current', job: pl.localJob }) }
    else if (cacheWorker) cacheWorker.postMessage({ type: 'stop' })
    if (bg) bg.on = false
  }
  // 这一集下完就下一集：只解析一次，失败只记一行，不重试。
  async function queueNextEp(){
    if (!cacheEnabled() || nextQueued || eps.indexOf(ep + 1) < 0) return
    nextQueued = true
    nextStat = {state:"正在解析"}
    try {
      var gen = generation
      var r = await fetch('/api/player/playlist?src=' + src + '&id=' + encodeURIComponent(id) + '&ep=' + (ep + 1), { cache: 'no-store', signal: mediaOwner.signal })
      var d = await r.json()
      if (gen !== generation) return
      if (!r.ok || !d.first){ nextStat.state = '解析失败'; slog('local cache next ep skipped ' + (d.code || d.error || r.status)); return }
      mergeSpeeds(d)
      d.first = await pickFastest(d.first, ep + 1, d.lines || [])
      if (gen !== generation) return
      if (!localEligible(d.first, true)){ nextStat.state = '当前线路不支持'; slog('local cache next ep not direct ' + d.first.kind); return }
      var job = await localJob(d.first, ep + 1)
      if (gen !== generation) return
      nextStat = {hash:job.hash,state:"已排队"}
      if (bg && bg.next){ bg = { job: job, on: false }; return }
      ensureWorker().postMessage({ type: 'job', priority: 'next', job: job })
    } catch (e) { if (gen === generation) nextStat.state = '解析失败'; slog('local cache next ep failed ' + (e && e.message)) }
  }

  // 本机下完的这一集，不管是哪条线路、哪个站下的：同一站同一番，或同一个 Bangumi 条目（稀饭 / Girigiri 互认）。
  // 联网开播时先查它，有就直接播，不再挑线路；断网 / 本站连不上时也靠它，没下完的缺口在断网时等不来。
  // 仅离线且没有真实目录时，选集只列本机已下完的集；点选集格子照常整页跳转（页面本身由 SW 的离线壳兜住），控制栏的下一集原地换
  function sameAnime(meta){ return (meta.src === src && String(meta.id) === String(id)) || (!!bgmId && String(meta.bgmId) === String(bgmId)) }
  async function findOffline(){
    if (!navigator.storage || !navigator.storage.getDirectory || !navigator.serviceWorker || !navigator.serviceWorker.controller) return null
    var top
    try { top = await (await navigator.storage.getDirectory()).getDirectoryHandle('media-cache') } catch (e) { return null }
    var hit = null, done = []
    for await (var entry of top.entries()){
      if (entry[1].kind !== 'directory') continue
      try {
        var meta = JSON.parse(await (await (await entry[1].getFileHandle('meta.json')).getFile()).text())
        if (!meta.complete || !sameAnime(meta)) continue
        if (done.indexOf(meta.ep) < 0) done.push(meta.ep)
        if (meta.ep === ep) hit = { hash: entry[0], meta: meta }
      } catch (e) {}
    }
    if (hit) hit.eps = done.sort(function(a, b){ return a - b })
    return hit
  }
  async function bootOffline(why, start, req, keepCatalog){
    var hit = await findOffline()
    if (req !== epRequest) return true
    if (!hit) return false
    slog('offline play ' + why + ' hash=' + hit.hash.slice(0, 8))
    if (!keepCatalog) eps = hit.eps
    // 离线时的页面可能借自别的番（SW 离线壳），换源按钮是那一番的；换源本来也要联网，直接收起
    if (!keepCatalog){ sourceOptions = []; renderSources(); cacheTitle = hit.meta.title || '' }
    if (cacheTitle){ $('ttl').textContent = cacheTitle; document.title = cacheTitle + ' · EP' + ep }
    renderEps(); renderLines(); renderGoodNote()
    localComplete = true
    var resume = takeResume()
    ;(start || mount)({ source: 0, kind: hit.meta.kind || 'mp4', url: hit.meta.key, localHash: hit.hash }, resume ? resume.t : 0, !!(resume && resume.playing))
    if (keepCatalog) queueNextEp()
    return true
  }

  function fail(txt, code, retry){
    agentReport('failed', code || txt)
    $('err-text').textContent = txt
    $('auth-link').classList.toggle('show', code === 'XIFAN_AUTH_REQUIRED' || code === 'AUTH_REQUIRED')
    $('err-retry').classList.toggle('show', !!retry)
    $('err-retry').onclick = retry || null
    $('err').classList.add('show')
  }
  function clearFail(){ $('err').classList.remove('show'); $('err-retry').onclick = null }

  // ——— 播放器 ———
  // ——— 卡顿汇总上报：每台播放器一条，PC 上几秒的短卡也进 Sentry ———
  // 「stall 20s」只在卡满 20 秒才报，PC 上反复「播 1~2 秒卡几秒」一条都不会进 Sentry（2026-10-06）。
  // 这里按次累计：跳进度后的等待单独算（那是在等源站下到新位置），其余的卡顿才是「不该卡」。
  // 消息固定成一句，Sentry 里聚成一个 Issue，数字放 extra。
  var qos = null
  function qosStart(line){
    qos = { line: line, mountAt: performance.now(), readyMs: -1, playAt: 0, startupMs: -1, stalls: 0, stallMs: 0, longest: 0,
      seeks: 0, seekMs: 0, seekLongest: 0, lastSeekAt: -1e9, fillSum: 0, fillN: 0, fillLow: 0, sent: false }
  }
  function qosStall(ms, since){
    if (!qos) return
    if (since >= qos.lastSeekAt && since - qos.lastSeekAt < 1500){ qos.seeks++; qos.seekMs += ms; qos.seekLongest = Math.max(qos.seekLongest, ms) }
    else { qos.stalls++; qos.stallMs += ms; qos.longest = Math.max(qos.longest, ms) }
  }
  function qosFlush(why){
    if (!qos || qos.sent) return
    if (firstGen === generation && stallSince) qosStall(performance.now() - stallSince, stallSince)
    var q = qos
    q.sent = true
    var bad = q.stalls > 0 || q.readyMs > 15000 || q.startupMs > 10000 || q.seekLongest > 10000
    var s1 = function(ms){ return (ms / 1000).toFixed(1) + 's' }
    var summary = 'stalls=' + q.stalls + ' stallTotal=' + s1(q.stallMs) + ' longest=' + s1(q.longest)
      + ' ready=' + (q.readyMs < 0 ? '-' : s1(q.readyMs)) + ' startup=' + (q.startupMs < 0 ? '-' : s1(q.startupMs)) + ' seekWaits=' + q.seeks + ' seekLongest=' + s1(q.seekLongest)
      + ' fill=' + (q.fillN ? (q.fillSum / q.fillN).toFixed(2) + 'x' : '-') + ' fillLow=' + q.fillLow + '/' + q.fillN
      + ' line=' + q.line + ' ep=' + ep + ' watched=' + s1(performance.now() - q.mountAt) + ' end=' + why
    slog('qos ' + summary)
    if (bad && window.playerMonitor){
      try { window.playerMonitor.report('playback qos', { summary: summary, stalls: q.stalls, stallTotalMs: Math.round(q.stallMs),
        longestMs: Math.round(q.longest), readyMs: Math.round(q.readyMs), startupMs: Math.round(q.startupMs), seekLongestMs: Math.round(q.seekLongest), fill: q.fillN ? +(q.fillSum / q.fillN).toFixed(2) : null, fillLow: q.fillLow, line: q.line, ep: ep }) } catch (e) {}
    }
  }

  function stopSource(){
    if (watchOwner) watchOwner.abort()
    qosFlush('switch')
    generation++
    if (hls){ try { hls.destroy() } catch (e) { slog('hls destroy ' + (e.stack || e.message)) } hls = null }
    mediaOwner.abort(); mediaOwner = new AbortController()
    fragmentFlow = null; hlsStopped = false; pendingCacheReads = 0
    if (tapeTimer !== null){ clearInterval(tapeTimer); tapeTimer = null }
    if (stallTimer !== null){ clearInterval(stallTimer); stallTimer = null }
    $('buf').classList.remove('show')
  }
  function destroyPlayer(){
    stopSource()
    if (art){ try { art.destroy(false) } catch (e) {} art = null }
    if (cacheWorker) cacheWorker.postMessage({ type: 'stop' })
    cur = null; offlineAt = null; switchAt = 0
    $('art').textContent = ''
  }

  // ——— 卡住时要看得见：转圈 + 一行「缓冲中 · 领先 N 秒」———
  // ArtPlayer 自己的 loading 在 seeked / progress 一到就收（iOS 上 seeked 立刻就发、progress 一有字节就发），
  // 所以真卡住的时候它反而是不转的。这里按「没暂停、currentTime 一秒多没走」自己判，判到就把圈亮回去。
  var stallTimer = null, stallSince = 0, lastT = -1, lastTAt = 0, stallReported = false, bufOwned = false
  function aheadOf(v){
    for (var i = 0; i < v.buffered.length; i++)
      if (v.buffered.start(i) <= v.currentTime + .05 && v.buffered.end(i) >= v.currentTime) return v.buffered.end(i) - v.currentTime
    return 0
  }
  function setBuffering(v, on, label){
    var box = $('buf')
    // 只收自己亮起来的圈：起播前 ArtPlayer 在拿到时长之前一直转圈，看门狗每 500ms 判一次「暂停中 → 不算卡」，
    // 不加这个闸就会把那个圈掐掉，画面变成 00:00 / 00:00 的黑框干等（真机 2026-09-23）。
    if (!on){ box.classList.remove('show'); if (art && bufOwned) art.loading.show = false; bufOwned = false; return }
    var ahead = aheadOf(v)
    box.textContent = (label || '缓冲中') + ' · 第 ' + fmt(v.currentTime) + ' · 已缓冲 ' + ahead.toFixed(1) + ' 秒'
    box.classList.add('show')
    if (art) art.loading.show = true
    bufOwned = true
  }
  function fmt(t){ t = Math.max(0, Math.floor(t || 0)); var m = Math.floor(t / 60), s2 = t % 60; return m + ':' + (s2 < 10 ? '0' : '') + s2 }
  var watchOwner = null, instance = 0, pauseSerial = 0
  function tapeEvent(name, v){
    tape.push(((performance.now() - tapeAt) / 1000).toFixed(2) + ' ' + name + ' ' + snapshot(v))
    if (tape.length > TAPE_MAX) tape.shift()
  }
  function ranges(r){
    var out = []
    for (var i = 0; i < r.length; i++) out.push(r.start(i).toFixed(2) + '-' + r.end(i).toFixed(2))
    return out.join(',') || '-'
  }
  function frameCount(v){
    var q = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality()
    return q && q.totalVideoFrames > 0 ? q.totalVideoFrames - q.droppedVideoFrames : -1
  }
  function traceClock(v, phase){
    var q = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality()
    var route = cur.localHash ? localComplete ? 'complete' : 'partial' : src === 'girigiri' && cur.kind === 'hls' && !cur.viaServer ? 'direct' : 'proxy'
    slog(phase + ' instance=' + instance + ' gen=' + generation + ' ' + src + ' ep=' + ep + ' line=' + cur.source + ' ' + cur.kind + '/' + route
      + ' ' + snapshot(v) + ' duration=' + v.duration + ' rate=' + v.playbackRate + ' seeking=' + v.seeking + ' ended=' + v.ended
      + ' frames=' + frameCount(v) + ' dropped=' + (q ? q.droppedVideoFrames : '-') + ' decoded=' + (v.webkitDecodedFrameCount || '-')
      + ' audioBytes=' + (v.webkitAudioDecodedByteCount || '-') + ' workerBps=' + dlBps + ' saved=' + (dl ? dl.have.size : '-') + ' buffered=' + ranges(v.buffered) + ' seekable=' + ranges(v.seekable), true)
  }
  function startStallWatch(v){
    if (stallTimer !== null) clearInterval(stallTimer)
    if (watchOwner) watchOwner.abort()
    watchOwner = new AbortController()
    var signal = watchOwner.signal, gen = generation
    var advances = 0, frames = frameCount(v), playingSeen = false, reported = false, followUp = false
    function reset(){
      lastT = v.currentTime; lastTAt = performance.now(); stallSince = 0; stallReported = false
      advances = 0; frames = frameCount(v); fillEnd = -1; fillRate = -1
      if (slow) slow.hist = []
    }
    reset()
    function event(e){
      if (gen !== generation || !art || art.video !== v) return
      var name = e.type
      tapeEvent(name, v)
      if (name === 'play'){
        playedGen = gen; reset()
        if (qos && qos.startupMs < 0) qos.playAt = performance.now()
      }
      if (name === 'playing'){
        playingSeen = true
        if (firstGen !== gen || !stallSince) setBuffering(v, false)
      }
      if (name === 'pause' || name === 'ended' || name === 'seeking' || name === 'seeked'){
        if (name === 'pause' && firstGen !== gen && stallSince && !reported && performance.now() - stallSince > 3000){
          reported = true; traceClock(v, 'startup paused playing=' + playingSeen)
        }
        if (name === 'pause'){ pauseSerial++; playingSeen = false }
        if (name === 'seeking'){ seekAt = performance.now(); seekPending = true; if (qos) qos.lastSeekAt = seekAt }
        if (name === 'seeked') seekPending = false
        reset(); setBuffering(v, false)
      }
      if (name === 'loadedmetadata' && qos && qos.readyMs < 0) qos.readyMs = performance.now() - qos.mountAt
    }
    'loadstart emptied loadedmetadata canplay play playing waiting stalled seeking seeked pause ended error'.split(' ').forEach(function(name){
      v.addEventListener(name, event, { signal: signal })
    })
    document.addEventListener('visibilitychange', function(){ reset(); tapeEvent(document.hidden ? 'hidden' : 'visible', v) }, { signal: signal })
    stallTimer = setInterval(function(){
      if (gen !== generation || !art || art.video !== v) return
      governBg(v)
      var now = performance.now(), t = v.currentTime
      if (document.hidden || v.paused || v.ended || playedGen !== gen){
        if (!v.seeking && !document.hidden){
          setBuffering(v, false)
          if (v.paused && v.readyState >= 1 && art.loading.show) art.loading.show = false
        }
        lastT = t; lastTAt = now; stallSince = 0; advances = 0; return
      }
      if (v.seeking || seekPending){ watchSlow(v, now); return }
      // 拖动和续播会跳过两次采样之间的画面，不是自然播放；帧计数不可用时单独标记
      var delta = t - lastT, currentFrames = frameCount(v)
      lastT = t
      if (delta < 0 || delta > Math.max(1, (now - lastTAt) / 1000 * v.playbackRate + .35)){ reset(); return }
      if (delta > 0 && (currentFrames < 0 || currentFrames > frames)){
        frames = currentFrames
        if (++advances >= 2){
          if (firstGen !== gen){
            firstGen = gen
            if (switchAt){ slog('slow switch confirmed after ' + Math.round(now - switchAt) + 'ms'); switchAt = 0 }
            if (qos && qos.playAt) qos.startupMs = now - qos.playAt
            slog('startup ' + (currentFrames < 0 ? 'clock-only' : 'confirmed') + ' gen=' + gen + ' ' + snapshot(v))
          } else if (stallSince && now - stallSince > 1500){
            qosStall(now - stallSince, stallSince)
            slog('stall recovered after ' + Math.round(now - stallSince) + 'ms ' + snapshot(v))
          }
          lastTAt = now; stallSince = 0; stallReported = false; setBuffering(v, false)
        }
        watchSlow(v, now); return
      }
      advances = 0
      if (now - lastTAt < 1200) return
      if (!stallSince) stallSince = lastTAt
      var startup = firstGen !== gen
      if (startup){
        if (!reported && now - stallSince > 20000){
          reported = true; traceClock(v, 'startup pending playing=' + playingSeen)
        } else if (reported && !followUp && now - stallSince > 40000){
          followUp = true; traceClock(v, 'startup still pending playing=' + playingSeen)
        }
      } else if (!stallReported && now - stallSince > 20000){
        stallReported = true; traceClock(v, 'stall 20s')
      }
      if (hlsStopped){
        setBuffering(v, false)
        art.loading.show = false
        return
      }
      setBuffering(v, true, startup ? '等待起播' : '缓冲中')
      watchSlow(v, now)
    }, 500)
  }

  // ——— 变慢就提前换：看下载领先播放多少秒。不到 30 秒且还在减少就在后台备好退路；不到 10 秒还没好转、
  // 或缺数据且已经卡满 3 秒（起播前和跳转后的等待放宽到 8 秒，边下边播起播本来就要 1.4~10 秒）就切，从当前时间点、保持播放 / 暂停接着播 ———
  // 退路只能是画面完全一致的：同一个文件的其他线路，或同一条线路改走服务端（拉的是同一个文件）。
  // 不同压制版本同一时间点可能差几秒，只在下一集开始时按速度换。
  // 本地缓存时 <video> 自己的缓冲被浏览器限量，代表不了下载进度，按下载器报的已落盘块 / 片算
  // 「开始播了没」「上次跳转」自己记：qos 在页面藏到后台时会重开一份，不能拿它当依据
  // ——— 退路之后接着缓存：退到经本站 / 不能本地缓存的线路后，这一集（下完再下一集）照样下进本机，但让着播放 ———
  // 暂停时 <video> 自己只缓冲两秒多就不拉了，带宽闲着；播放中缓冲领先满 60 秒才下，掉到 20 秒以下就停，
  // 两个门槛隔开免得来回开关。停 = 中止当前连接，再开从盘上缺的块续下，不重下。源站拒绝过（failed）的不再开
  var bg = null, deadJobs = {}
  function keepCaching(pl){
    if (pl.localJob && !deadJobs[pl.localJob.hash]) bg = { job: pl.localJob, on: false }
  }
  function governBg(v){
    if (!bg || !bg.job) return
    var ahead = aheadOf(v), idle = v.paused || v.ended
    var want = offlineAt === null && navigator.onLine && !fragmentBusy() && (idle || (firstGen === generation && ahead >= (bg.on ? 20 : 60)))
    if (want === bg.on) return
    bg.on = want
    if (want) ensureWorker().postMessage({ type: 'job', priority: 'current', job: bg.job })
    else if (cacheWorker) cacheWorker.postMessage({ type: 'stop' })
    slog('bg cache ' + (want ? 'resume' : 'yield') + ' ep' + bg.job.ep + ' ahead=' + ahead.toFixed(1) + (idle ? ' paused' : ''))
  }
  var slow = null, triedLines = {}, switchAt = 0, playedGen = -1, seekAt = -1e9, pendingResume = 0, firstGen = -1, seekPending = false
  function downloadAhead(v){
    if (!cur || !cur.localHash) return aheadOf(v)
    if (localComplete) return Infinity
    if (!dl || !Number.isFinite(v.duration) || v.duration <= 0) return aheadOf(v)
    var t = v.currentTime
    if (dl.kind === 'mp4'){
      var rate = dl.total / v.duration, at = t * rate, i = Math.floor(at / dl.chunk)
      while (dl.have.has(i)) i++
      return Math.max(0, (Math.min(dl.total, i * dl.chunk) - at) / rate)
    }
    var start = 0, k = 0
    while (k < dl.segs.length && start + dl.segs[k][1] <= t){ start += dl.segs[k][1]; k++ }
    var end = start
    while (k < dl.segs.length && dl.have.has(dl.segs[k][0])){ end += dl.segs[k][1]; k++ }
    return Math.max(0, end - t)
  }
  function watchSlow(v, now){
    if (!slow || slow.gen !== generation) slow = { gen: generation, hist: [], fb: null, preparing: false, switching: false }
    // 切到后台 / 锁屏时浏览器把 <video> 和 SW 一起挂起，seek 落不了地不是源慢。时间不能算在等待里：
    // 真机 11-08 20:37 本机整集已在、续播跳 1065 秒，用户切走 16 秒回来，看门狗当成「seek 卡了 8 秒」把本机整个换掉
    if (document.hidden){ if (seekPending) seekAt = now; slow.hist = []; return }
    if (v.paused || playedGen !== generation || slow.switching || !navigator.onLine || offlineAt !== null || fragmentBusy()) return
    var ahead = downloadAhead(v)
    if (!seekPending && !stallSince && Number.isFinite(v.duration) && v.currentTime + ahead >= v.duration - .25) return
    // HLS 一整片到齐后才跳涨，不能把正常的片间间隔当成持续掉速
    var windowMs = fragmentFlow ? Math.max(5000, Math.min(20000, (fragmentFlow.duration || 0) * 2000)) : 5000
    slow.hist.push([now, ahead, v.currentTime + ahead])
    while (now - slow.hist[0][0] > windowMs) slow.hist.shift()
    var settled = now - slow.hist[0][0] >= windowMs - 1000, before = slow.hist[0][1]
    // 跳转后新位置的「领先量」从 0 起算，不是下载变慢：等跳转落地（seeked）之前不看趋势，只看是不是真的等不到数据。
    // 本地缓存跳到还没下的位置，要等下载器把那一块（1MB）整块落盘才有首字节，按本机实测速度估这一块要多久，再留一倍余量
    var stalled = seekPending ? now - seekAt : (stallSince ? now - stallSince : 0)
    var stuck = (seekPending || v.readyState < 3 || !aheadOf(v)) && stalled >= (seekPending ? seekWaitMs() : firstGen !== generation ? 8000 : 3000)
    if (firstGen !== generation && !stuck) return
    if ((!seekPending && settled && ahead < 30 && ahead < before - .5) || stuck) prepareFallback()
    // 已经卡住时不等同文件线路找完（要解析、要读文件信息），有同一条线路改走服务端就先切过去
    var fb = slow.fb || (stuck ? slow.server : null)
    // 整个窗口没有新片时，先让分片加载器处理超时，已有缓冲用尽后仍可走同文件退路
    var growing = !fragmentFlow || v.currentTime + ahead > slow.hist[0][2] + .5
    if (fb && (stuck || (growing && !seekPending && settled && ahead < 10 && ahead <= before))) switchFallback(v, ahead, fb)
  }
  function fragmentBusy(){
    if (hlsStopped) return true
    if (cur && cur.localHash && deadJobs[cur.localHash] && deadJobs[cur.localHash].terminal) return true
    // 本机分片还在等下载器，不能让缓冲看门狗提前换到中转再发一次
    if (cur && cur.localHash && cur.kind === 'hls' && !localComplete && (!hls || !dl || pendingCacheReads)) return true
    // 还没拿到响应时无法排除上游拒绝，慢速切线不能抢在分片超时前绕路重发
    if (!fragmentFlow) return false
    if (fragmentFlow.waiting || fragmentFlow.failed) return true
    // 停传中的分片由加载器处理。仍持续收包但整体跟不上时保留原有的慢速切线
    for (var last of fragmentFlow.partial.values()) if (performance.now() - last >= 3000) return true
    return false
  }
  function seekWaitMs(){
    if (!cur || !cur.localHash || localComplete) return 8000
    if (dl && dl.kind === 'mp4'){
      var bps = dlBps || lineSpeed(cur.source) || 1.5e6
      return Math.min(60000, Math.max(8000, dl.chunk * 8 / bps * 2000 + 4000))
    }
    return 15000
  }
  async function prepareFallback(){
    var st = slow, pl = cur, gen = generation
    if (st.preparing) return
    st.preparing = true
    var direct = pl.localHash || (src === 'girigiri' && pl.kind === 'hls')
    var sv = direct && !pl.viaServer ? serverOf(pl) : null
    if (sv) st.server = sv
    var candidates = rankedLines(pl.source)
    if (!candidates.length){ st.fb = sv; return }
    var mine = await fingerprint(pl)
    if (gen !== generation || fragmentBusy()) return
    if (mine){
      var base = lineSpeed(pl.source), tries = 0
      for (var x of candidates){
        if (triedLines[x.source] || (x.bps && base && x.bps <= base)) continue
        var cand = resolved[x.source]
        if (!cand){
          // 稀饭解析接口有限流：一次最多再解析两条
          if (tries >= 2) break
          tries++
          try { cand = await resolveSource(x.source, ep) } catch (e){ if (e.name === 'AbortError') return; slog('fallback resolve failed source=' + x.source + ' ' + (e && e.message)); continue }
        }
        if (gen !== generation || fragmentBusy()) return
        var other = await fingerprint(cand)
        if (gen !== generation || fragmentBusy()) return
        if (other === mine){ st.fb = cand; break }
        slog('fallback line=' + x.source + ' not same file')
      }
    }
    if (gen !== generation) return
    if (!st.fb) st.fb = st.server || null
    slog('fallback ' + (st.fb ? 'ready line=' + st.fb.source + (st.fb.viaServer ? ' server' : '') : 'none') + ' from line=' + pl.source + ' fp=' + (mine ? mine.slice(0, 24) : '-'))
  }
  async function switchFallback(v, ahead, fb){
    var st = slow
    if (st.switching) return
    st.switching = true
    var from = cur, gen = generation, seek = seekAt
    try {
      var health = await checkConnection()
      if (!health.ok){ slog('slow switch connectivity HTTP ' + health.status); return }
    } catch (e){
      if (gen !== generation) return
      slog('slow switch connectivity ' + (e.stack || e.message))
      if (!navigator.onLine) holdForNetwork()
      return
    }
    if (gen !== generation || st !== slow || offlineAt !== null || !navigator.onLine) return
    if (fragmentBusy() || v.paused || seek !== seekAt || downloadAhead(v) > ahead + .5){
      st.switching = false
      return
    }
    var next = fb.viaServer ? fb : await prepareLocal(fb, from.localHash)
    if (gen !== generation || st !== slow || !navigator.onLine || offlineAt !== null) return
    if (fragmentBusy() || v.paused || seek !== seekAt){ st.switching = false; return }
    // 等待连通性检查时仍可能在播，取切换这一刻的进度
    var at = pendingResume || v.currentTime || 0
    triedLines[from.source] = true
    slog('slow switch line=' + from.source + (from.localHash ? ' local' : '') + ' -> line=' + fb.source + (fb.viaServer ? ' server' : '')
      + ' t=' + at.toFixed(1) + ' ahead=' + ahead.toFixed(1) + ' stalled=' + (stallSince ? Math.round(performance.now() - stallSince) : 0) + 'ms')
    if (!next.localJob) keepCaching(from)
    switchAt = performance.now()
    swapSource(next, at, !v.paused)
  }
  function plainOf(pl){ var p = Object.assign({}, pl); delete p.localHash; delete p.localJob; return p }
  // 开播直接用了本机下完的那份时，线路里只有去掉签名的 host+路径（没有 s、没有协议），原样退回经本站会请求一个永远播不了的地址（真机 video code=4 连环报错）。
  // 这种线路要换成开播时解析出的那条真线路
  function serverOf(pl){
    if (pl.s) return Object.assign(plainOf(pl), { viaServer: true })
    return bootFirst ? Object.assign({}, bootFirst, { viaServer: true }) : null
  }

  function mount(pl, resumeAt, autoplay){
    destroyPlayer()
    bg = null
    var gen = generation
    cur = pl; clearFail(); renderLines()
    switchDownload(pl)
    agentReport('source_selected', 'line ' + pl.source + ' ' + pl.kind)
    slog('mount line=' + pl.source + ' kind=' + pl.kind + (pl.localHash ? ' local' : '') + (resumeAt ? ' resume=' + resumeAt.toFixed(1) : ''))
    // 组件默认会自行重挂五次，既不知道 HTTP 状态，也不知道用户是否已经换集
    Artplayer.RECONNECT_TIME_MAX = 0
    instance++
    art = new Artplayer({
      container: '#art',
      url: mediaUrl(pl),
      type: pl.kind === 'hls' ? 'm3u8' : 'mp4',
      id: src + ':' + id + ':' + ep,
      autoplay: !!autoplay,
      playsInline: true,
      autoPlayback: !resumeAt,
      autoOrientation: true,
      setting: true,
      playbackRate: true,
      fullscreen: true,
      fullscreenWeb: true,
      hotkey: true,
      miniProgressBar: true,
      fastForward: true,
      lock: true,
      airplay: true,
      lang: 'zh-cn',
      theme: '#2f7d5e',
      // 全屏时也能换下一集；播完仍不自动跳，只给按钮
      controls: [{
        name: 'play-stats',
        position: 'right',
        index: 1,
        tooltip: '播放统计',
        html: '<i class="art-icon"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19V9m6 10V4m6 15v-7m5 7H2"/></svg></i>',
        click: function(){ $('ps-toggle').click() },
      }, {
        name: 'next-ep',
        position: 'left',
        index: 11,
        tooltip: '下一集',
        html: '<i class="art-icon next-ep-ic"><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M6 5.5v13a1 1 0 0 0 1.5.86l10-6.5a1 1 0 0 0 0-1.72l-10-6.5A1 1 0 0 0 6 5.5z"/><rect x="18" y="5" width="2.4" height="14" rx="1"/></svg></i>',
        click: function(){ var n = nextEpOf(); if (n != null) switchEp(n) },
      }],
      customType: {
        // 退路换源时同一台播放器会再调一次，线路和代次按调用那一刻的 cur / generation 取，不能用 mount 时的闭包
        m3u8: function(video, url){
          if (!art || art.video !== video || !cur || url !== mediaUrl(cur)) return
          var gen = generation, local = !!(cur && cur.localHash)
          if (window.Hls && Hls.isSupported()){
            var noRetry = { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 }
            // 本地缓存的分片要等下载器整片落盘才回头，首字节天然比直连晚，放宽等待；不加重试。
            var policy = { default: { maxTimeToFirstByteMs: local ? 30000 : 10000, maxLoadTimeMs: local ? 45000 : 30000, timeoutRetry: noRetry, errorRetry: noRetry } }
            var fragments = local ? policy : { default: Object.assign({}, policy.default, { maxTimeToFirstByteMs: 15000, maxLoadTimeMs: 45000 }) }
            hls = new Hls({ xhrSetup: function(xhr, url){
              if (gen !== generation) return
              if (local){ observeCacheRead(xhr, gen); return }
              if (transferId && url.indexOf(location.origin+'/api/player/seg?') === 0){
                if (!xhr.readyState) xhr.open('GET',url,true)
                xhr.setRequestHeader('X-Playback-Id',transferId)
              }
              observeReceive(xhr,gen)
            }, fLoader: local ? undefined : fragmentLoader(gen), errorController: fragmentErrorController(),
              maxBufferLength: 90, maxMaxBufferLength: 120, backBufferLength: 60,
              manifestLoadPolicy: policy, playlistLoadPolicy: policy, keyLoadPolicy: policy, fragLoadPolicy: fragments })
            hlsObserved = !local
            hls.on(Hls.Events.FRAG_BUFFERED, function(e, d){
              if (gen !== generation || !d.frag) return
              tapeEvent('frag ' + d.frag.sn + ' ' + d.frag.type, video)
              if (fragmentFlow && d.frag.type === 'main' && d.frag.duration > 0) fragmentFlow.duration = d.frag.duration
              recordFragment(d.frag)
            })
            hls.on(Hls.Events.BUFFER_CODECS, function(e, d){
              slog('hls codecs ' + Object.keys(d).map(function(k){ return k + '=' + (d[k] && d[k].codec) }).join(' ') + ' mms=' + !!window.ManagedMediaSource)
            })
            hls.on(Hls.Events.ERROR, function(e, data){
              if (gen === generation && data && data.type === 'mediaError') slog('hls media ' + data.details + ' fatal=' + data.fatal + ' ' + (data.error && data.error.message || '') + (data.frag ? ' sn=' + data.frag.sn : ''))
              if (gen === generation && data && data.fatal) onMediaError('hls ' + data.type + '/' + data.details, data)
            })
            hls.loadSource(url); hls.attachMedia(video)
          } else if (video.canPlayType('application/vnd.apple.mpegurl')){
            video.src = url
          } else {
            onMediaError('浏览器不支持 HLS')
          }
        }
      }
    })
    var v = art.video, me = art
    // 只观察这一台播放器，不替换页面原型，也不改变调用方收到的 Promise
    var nativePlay = v.play
    ;['pause', 'load'].forEach(function(method){
      var original = v[method]
      v[method] = function(){
        if (art === me) tapeEvent(method + '() ' + (navigator.userActivation && navigator.userActivation.isActive ? 'gesture' : 'script'), v)
        return original.call(v)
      }
    })
    v.play = function(){
      var g = generation
      if (art === me) tapeEvent('play() ' + (navigator.userActivation && navigator.userActivation.isActive ? 'gesture' : 'script'), v)
      var result = nativePlay.call(v)
      if (result) result.then(function(){
        if (art === me && generation === g) tapeEvent('play fulfilled', v)
      }, function(e){
        if (art === me && generation === g) slog('play rejected gen=' + g + ' ' + (e && e.name) + ' ' + snapshot(v), true)
      })
      return result
    }
    qosStart(pl.source)
    v.addEventListener('timeupdate', function(){
      if (!cur || nextAsked || art !== me || src !== 'xifan' || (cur && cur.localHash)) return
      if (!Number.isFinite(v.duration) || v.duration <= 0 || v.currentTime < v.duration * 0.7) return
      nextAsked = true
      fetch('/api/player/prefetch-next?src=' + src + '&id=' + encodeURIComponent(id) + '&ep=' + ep, { method: 'POST', keepalive: true })
        .then(function(r){ slog('prefetch-next ep' + (ep + 1) + ' status=' + r.status) })
        .catch(function(e){ slog('prefetch-next failed ' + (e && e.message)) })
    })
    startTape(v)
    tapeEvent('src ' + pl.kind + ' gen=' + generation, v)
    startStallWatch(v)
    agentWatch(v)
    pendingResume = resumeAt || 0; seekPending = false
    if (resumeAt){
      v.addEventListener('loadedmetadata', function once(){
        v.removeEventListener('loadedmetadata', once)
        if (gen !== generation) return
        pendingResume = 0
        try { v.currentTime = Math.min(resumeAt, Number.isFinite(v.duration) ? Math.max(0, v.duration - .25) : resumeAt) } catch (e) {}
      })
    }
    art.on('video:canplay', function(){ agentReport('media_canplay') })
    art.on('video:playing', function(){ agentReport('media_canplay'); agentReport('playing') })
    // 只认**当前这台**播放器的错：换线 / 重试销毁旧实例时，旧 <video> 被清 src 也会冒一个 code=4，
    // 不挡就会把刚挂好的新播放器盖上一条「播放出错」（真机截图：能播、进度条正常，红框却在）。
    // 同一台换源时浏览器开始加载新地址就会把 v.error 清空，旧地址的错不会落到新源头上
    art.on('video:error', function(){
      if (art !== me || !v.error) return
      onMediaError('video code=' + v.error.code)
    })
    // 没起播前别转圈：ArtPlayer 在 canplay 之前一直显示 loading，可首播要等用户点，那不是「在加载」。
    art.on('ready', function(){ if (!autoplay) art.loading.show = false; agentReport('player_ready', 'line ' + pl.source); renderNextBtn() })
  }

  ${fragmentScript}

  function freezeFrame(v){
    if (!v.videoWidth || v.readyState < 2) return
    try {
      var c = document.createElement('canvas'), k = Math.min(1, 960 / v.videoWidth)
      c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k)
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height)
      v.poster = c.toDataURL('image/jpeg', .8)
    } catch (e){ slog('freeze frame failed ' + (e && e.name)) }
  }

  // 退路：同一台播放器、同一个 <video> 只换地址。整台销毁重建会退出全屏、控件和进度条先归 0，
  // 用户以为看着看着断了。控制栏下一集也复用播放器，手动换线路仍走 mount
  function swapSource(pl, at, playing, why){
    if (!art) return mount(pl, at, playing)
    stopSource()
    var gen = generation, v = art.video, beforePause = pauseSerial
    cur = pl; clearFail(); renderLines()
    switchDownload(pl)
    agentReport('source_selected', 'line ' + pl.source + ' ' + pl.kind)
    slog('swap line=' + pl.source + ' kind=' + pl.kind + (pl.localHash ? ' local' : '') + ' resume=' + at.toFixed(1) + (playing ? ' playing' : ''))
    qosStart(pl.source)
    pendingResume = at; seekPending = false
    // 换地址会把画面清成黑的，新地址出画面要几秒（11-02 实测 4.7 秒，大头是手机下新地址的 moov）。
    // 先把当前帧截成 poster，等待期间停在这一帧上，看着像普通缓冲而不是断了。不预拉新地址：触发退路时本机网速已经不够，再分一份只会提前卡住
    freezeFrame(v)
    v.addEventListener('playing', function once(){ v.removeEventListener('playing', once); v.removeAttribute('poster') })
    v.addEventListener('loadedmetadata', function once(){
      v.removeEventListener('loadedmetadata', once)
      if (gen !== generation) return
      pendingResume = 0
      try { if (at > 0) v.currentTime = Math.min(at, Number.isFinite(v.duration) ? Math.max(0, v.duration - .25) : at) } catch (e) {}
      if (playing && beforePause === pauseSerial) v.play().catch(function(e){ slog('swap play rejected ' + (e && e.name)) })
    })
    // ArtPlayer 每次换地址都按 option.type 重新挑播放方式（m3u8 走上面的 hls.js，mp4 直接给 <video>），
    // stopSource 已经拆掉旧的 hls.js，所以 mp4 / HLS 互换也能留在同一台播放器里
    art.option.type = pl.kind === 'hls' ? 'm3u8' : 'mp4'
    art.url = mediaUrl(pl)
    setBuffering(v, true, why || '换线路中')
    startTape(v)
    tapeEvent('src ' + pl.kind + ' gen=' + generation, v)
    startStallWatch(v)
  }

  // 本机文件有独立退路；浏览器不暴露 MP4 失败的 HTTP 状态，不能当作传输中断自动重发。
  var bootFirst = null, decodeFix = { gen: -1, n: 0, at: 0 }
  // 每个播放页（一集）只触发一次下一集预取；换线重挂播放器也不再发
  var nextAsked = false
  function checkConnection(cancel){
    var signals = [mediaOwner.signal, AbortSignal.timeout(8000)]
    if (cancel) signals.push(cancel)
    var signal = AbortSignal.any(signals)
    return fetch('/api/health?playback=1', { cache: 'no-store', signal: signal })
  }
  var checkingLocal = -1
  function fragmentMessage(status, detail){
    if (status === 403) return '视频请求被拒绝（HTTP 403）'
    if (status === 429) return '视频请求受限（HTTP 429），请稍后再试'
    if (status === 503) return '视频服务暂时不可用（HTTP 503），请稍后再试'
    return (status ? '视频请求失败（HTTP ' + status + '）' : detail) + '，可从当前进度重试'
  }
  async function onMediaError(why, data){
    if (!cur || !art) return
    var v = art.video
    var network = data && data.type === 'networkError'
    // 同一故障随后冒出的 video.error 不能触发解码恢复或绕过已经停下的分片请求
    if (hlsStopped && !network) return
    var http = network && data.response && data.response.code
    var xhr = network && data.networkDetails
    var relay = xhr && xhr.readyState === 4 && xhr.getResponseHeader && (cur.viaServer || src === 'xifan' || cur.localHash)
    var upstream = (xhr && xhr.mtUpstream) || (relay && Number(xhr.getResponseHeader('X-Upstream-Status')))
    if (upstream) http = upstream
    if (http) why += ' HTTP ' + http
    if (network){
      var stats = data.stats || (data.frag && data.frag.stats)
      var phase = xhr && xhr.mtStatus || data.response && data.response.code || 0
      var route = cur.localHash ? 'local' : src === 'girigiri' && !cur.viaServer ? 'direct' : 'relay'
      why += ' route=' + route + ' ep=' + ep + ' line=' + cur.source + ' sn=' + (data.frag ? data.frag.sn : '-')
        + ' response=' + (phase || 'unknown') + ' upstream=' + (upstream || 'unknown') + ' bytes=' + (stats && stats.loaded || 0)
        + ' expected=' + (xhr && xhr.mtExpected || 'unknown')
        + ' elapsedMs=' + (stats && stats.loading ? Math.round(performance.now() - stats.loading.start) : '-')
        + (transferId ? ' transfer=' + transferId.slice(0, 12) : '')
    }
    slog('media error ' + why + ' ' + snapshot(v) + ' host=' + hostOf(cur.url), true)
    var at = pendingResume || v.currentTime || 0, pl = cur
    if (offlineAt !== null){
      if (!(http >= 400 && (!pl.localHash || upstream))) return
      offlineAt = null
    }
    if (!navigator.onLine && !http && !(pl.localHash && localComplete)){ holdForNetwork(); return }
    if (network){
      hlsStopped = true
      if (fragmentFlow) fragmentFlow.failed = true
      setBuffering(v, false)
      art.loading.show = false
    }
    // hls.js 的解码错按它官方做法原地恢复：先 recoverMediaError，再不行换音频编码再恢复，都在同一个 <video> 上，不黑屏不换源。
    // 数据本身坏了（如 11-15 飙马野郎 ep1 第 4 片被截断）原地恢复救不回来，4 秒没走过出错点就照原来的路退回
    if (!network && hls && (v.error && v.error.code === 3 || /mediaError/.test(why))){
      if (decodeFix.gen !== generation) decodeFix = { gen: generation, n: 0, at: 0 }
      var nowMs = performance.now()
      // 同一次解码错 <video> 和 hls.js 各报一遍，1 秒内的算同一次
      if (nowMs - decodeFix.at < 1000) return
      if (nowMs - decodeFix.at > 60000) decodeFix.n = 0
      if (decodeFix.n < 2){
        decodeFix.n++; decodeFix.at = nowMs
        slog('decode recover #' + decodeFix.n + ' t=' + at.toFixed(1))
        var wasPlaying = !v.paused, g = generation, n = decodeFix.n
        try {
          if (n === 2) hls.swapAudioCodec()
          hls.recoverMediaError()
          // 恢复会重建 MediaSource，<video> 停在暂停、不再报错，看门狗只盯播放中的卡顿，于是一直黑着（真机 11-15 第 39 秒）。
          // 自己接着播，4 秒内没走过出错点就当这一步没救回来，进下一步
          if (wasPlaying) v.play().catch(function(){})
          setTimeout(function(){
            if (g !== generation || decodeFix.n !== n || !art || art.video !== v) return
            if (v.paused || v.seeking || document.hidden) return
            if (v.currentTime > at + .5) { slog('decode recover #' + n + ' ok t=' + v.currentTime.toFixed(1)); return }
            slog('decode recover #' + n + ' stuck t=' + v.currentTime.toFixed(1) + ' ' + snapshot(v))
            decodeFix.at = 0
            onMediaError('decode stuck mediaError')
          }, 4000)
          return
        } catch (e){ slog('decode recover failed ' + (e && e.message)) }
      }
    }
    if (!navigator.onLine && !http){ fail('本机缓存读取失败，联网后请重试', 'LOCAL_UNREADABLE', boot); return }
    if (pl.localHash){
      var failure = deadJobs[pl.localHash]
      var cacheError = relay && xhr.getResponseHeader('X-Media-Cache-Failure')
      var timedOut = cacheError === 'timeout' || (failure && failure.timeout) || (network && /TimeOut$/.test(data.details))
      if (pl.kind === 'hls' && ((failure && failure.terminal) || upstream >= 400 || timedOut || cacheError === 'terminal')){
        var status = upstream || (failure && failure.status)
        var failedGen = generation
        if (cacheWorker) cacheWorker.postMessage({ type: 'stop' })
        fail(fragmentMessage(status, timedOut ? '视频分片加载超时' : '视频分片传输中断'), 'LOCAL_HLS_FAILED', function(){
          if (generation !== failedGen) return
          if (!navigator.onLine){ holdForNetwork(); return }
          var retry = serverOf(pl)
          if (retry) swapSource(retry, pendingResume || v.currentTime || 0, !v.paused)
          else boot()
        })
        return
      }
      var checkGen = generation
      if (checkingLocal === checkGen) return
      checkingLocal = checkGen
      try {
        var health = await checkConnection()
        if (checkGen !== generation || offlineAt !== null) return
        if (!health.ok){
          fail('本站连接检查返回 HTTP ' + health.status, 'HEALTH_HTTP', boot)
          return
        }
        failure = deadJobs[pl.localHash]
        if (failure && failure.early && failure.restricted && navigator.onLine) noteBlocked(hostOf(pl.url), failure.reason)
      } catch (e){
        if (checkGen !== generation) return
        slog('local fallback connectivity ' + e.name)
        if (!navigator.onLine) holdForNetwork()
        else fail('暂时连接不上本站，请检查网络后重试', 'HEALTH_FAILED', boot)
        return
      } finally { if (checkingLocal === checkGen) checkingLocal = -1 }
    }
    if (pl.localHash && !pl.source && bootFirst){
      // 开播直接用了本机下完的那份（可能是别的线路 / 别的站下的），坏了就回到正常挑线路
      localOff = true
      var playing = !v.paused
      var owner = generation
      pickFastest(bootFirst, ep, lines).then(function(p){ if (generation === owner) swapSource(p, at, playing && !v.paused) })
      return
    }
    if (pl.localHash && !pl.source && !bootFirst){
      stashResume(); localOff = true; boot(); return
    }
    if (pl.localHash){
      localOff = true
      keepCaching(pl)
      var plain = serverOf(pl)
      if (!plain){ fail('这一集没有下到本机，本机文件也读不出来', 'LOCAL_UNREADABLE', function(){ boot() }); return }
      if (!blockedHost(hostOf(plain.url))) delete plain.viaServer
      resolved[pl.source] = plain
      swapSource(plain, at, !v.paused)
      return
    }
    var g = generation
    if (network && data.frag && (data.details === 'fragLoadTimeOut' || data.details === 'fragLoadError')){
      var msg = data.details === 'fragLoadTimeOut' ? '视频分片加载超时' :
        data.response && data.response.text === '视频分片不完整' ? data.response.text :
        data.stats && data.stats.loaded ? '视频分片传输中断' : '未能获取视频分片'
      fail(fragmentMessage(http, msg), data.details, function(){
        if (g !== generation || !art || !cur) return
        if (!navigator.onLine){ holdForNetwork(); return }
        var t = pendingResume || v.currentTime || 0
        if (!hls || !fragmentFlow || v.error || !v.readyState) return mount(pl, t, !v.paused)
        clearFail()
        fragmentFlow.rejected = fragmentFlow.failed = hlsStopped = false
        slow = null
        hls.startLoad(t, true)
      })
      return
    }
    fail(network ? fragmentMessage(http, '视频加载失败（' + data.details + '）') : '这条线路播放出错（' + why + '）', 'MEDIA_ERROR', function(){
      if (g === generation) mount(pl, pendingResume || v.currentTime || 0, !v.paused)
    })
  }

  // ——— 断网：记住位置，online 后同线路恢复一次 ———
  function holdForNetwork(){
    if (!art || !cur || offlineAt !== null || hlsStopped) return
    // 错误页正文也可能卡住，此时离线再联网不能把已经读到的拒绝变成自动重试
    if (fragmentFlow && fragmentFlow.rejected) return
    if (cur.localHash && deadJobs[cur.localHash] && deadJobs[cur.localHash].terminal) return
    // 整集已经在本机：断网不影响播放，不打断
    if (cur && cur.localHash && localComplete) return
    var v = art.video
    offlineAt = performance.now(); offlineTime = pendingResume || v.currentTime || 0; offlineWasPlaying = !v.paused
    slog('offline t=' + offlineTime.toFixed(1))
    if (fragmentFlow) fragmentFlow.active.forEach(function(record){ record('offline', 'pause') })
    if (hls) hls.stopLoad()
    if (cacheWorker) cacheWorker.postMessage({ type: 'stop' })
    try { v.pause() } catch (e) {}
    fail('网络已断开 · 恢复后接着播', 'OFFLINE', function(){ recover() })
  }
  var recoveringGen = -1
  function recover(){
    if (offlineAt === null || !cur || !navigator.onLine || recoveringGen === generation) return
    var t = offlineTime, playing = offlineWasPlaying, pl = cur, gen = generation, req = epRequest
    recoveringGen = gen
    checkConnection().then(function(r){
      if (gen !== generation || req !== epRequest || offlineAt === null || !navigator.onLine) return
      if (!r.ok) throw new Error('health ' + r.status)
      clearFail(); mount(pl, t, playing)
    }).catch(function(e){
      if (gen !== generation || req !== epRequest || offlineAt === null) return
      slog('recover failed ' + (e.stack || e.message))
      fail('网络恢复后仍连接不上本站，请重试', 'HEALTH_FAILED', recover)
    }).finally(function(){ if (recoveringGen === gen) recoveringGen = -1 })
  }
  window.addEventListener('offline', holdForNetwork)
  window.addEventListener('online', function(){ setTimeout(recover, 600) })
  window.addEventListener('pagehide', function(){ qosFlush('leave'); if (art){ try { art.video.pause() } catch (e) {} } stashResume() })
  // 历史：09-21 曾「离开 3 分钟整页刷新」、之后又试过「回前台查登录」，都撤掉了——没坏也刷新要重新缓冲；
  // 刷新后看到一行 JSON 的真因（换源拼错地址、/page 未登录回 JSON）已在服务端修掉。
  // 这里只在藏到后台时记一下进度：iOS 回收整个标签页后浏览器自己重载，boot() 取回接着播。
  document.addEventListener('visibilitychange', function(){
    if (document.visibilityState === 'hidden'){ stashResume(); qosFlush('hidden'); if (art && cur) qosStart(cur.source) }
    else { if (seekPending) seekAt = performance.now(); if (stallSince) stallSince = performance.now() }
  })

  // ——— 线路 / 选集 / 源 ———
  var lineRequest = 0
  async function selectLine(source){
    if (cur && cur.source === source && !bootController && !$('err').classList.contains('show')) return
    cancelBoot()
    var req = ++lineRequest, owner = mediaOwner
    clearFail()
    if (emptyLines[source]){ noEpisode(source); return }
    var pl = resolved[source]
    if (!pl){
      try {
        pl = await resolveSource(source, ep)
      } catch (e){
        if (req !== lineRequest || owner.signal.aborted) return
        slog('resolve failed source=' + source + ' msg=' + (e && e.message))
        if (e && e.code === 'LINE_EMPTY'){ emptyLines[source] = true; renderLines(); noEpisode(source); return }
        fail('线路 ' + source + ' 解析失败：' + (e && e.message), e && e.code, function(){ selectLine(source) })
        return
      }
    }
    if (req !== lineRequest || owner.signal.aborted) return
    pl = await prepareLocal(pl)
    if (req !== lineRequest || owner.signal.aborted) return
    mount(pl, 0, true)
  }
  async function resolveSource(source, n){
    if (n === ep && resolved[source]) return resolved[source]
    var owner = mediaOwner, request = lineRequest
    var r = await fetch('/api/player/resolve?src=' + src + '&id=' + encodeURIComponent(id) + '&ep=' + n + '&source=' + source, { cache: 'no-store', signal: owner.signal })
    var d = await r.json()
    if (owner.signal.aborted || request !== lineRequest) throw new DOMException('线路请求已取消', 'AbortError')
    if (!r.ok || !d.url){
      if (n === ep && d.code === 'LINE_EMPTY'){ emptyLines[source] = true; renderLines() }
      throw Object.assign(new Error(d.error || ('HTTP ' + r.status)), { code: d.code })
    }
    if (n === ep) resolved[source] = d
    return d
  }
  // 开播时只按速度挑：服务端给的第一条之外，只去解析比它明显快（记录快 15% 以上）的线路，最多两条，
  // 不把所有线路都解析一遍（稀饭解析接口有限流）。没有这一集的线路解析会失败，换下一条。
  // 6Mbps = 番剧 1080p 码率 2.7~4.2Mbps 留一倍余量。第一条已经够这个数就不换：全站速度表有误差，
  // 为 20 比 15 这种差距换线只会来回折腾；第一条还没测过时，已知的线路至少这么快才换过去，
  // 测过但更慢的线路不该压过没测过的
  var KNOWN_FAST = 6e6
  async function pickFastest(first, n, list){
    var base = lineSpeed(first.source), tries = 0
    if (base >= KNOWN_FAST) return first
    var bar = base ? base * 1.15 : KNOWN_FAST
    for (var x of rankedLines(first.source, list)){
      if (x.bps <= bar || tries >= 2) break
      tries++
      try {
        var pl = await resolveSource(x.source, n)
        if (lineSpeed(pl.source) > bar){
          slog('auto line ep' + n + ' ' + first.source + ' -> ' + pl.source + ' ' + (lineSpeed(pl.source) / 1e6).toFixed(1) + 'Mbps vs ' + (base / 1e6).toFixed(1))
          return pl
        }
      } catch (e){ if (e.name === 'AbortError') return first; slog('auto line resolve failed ep' + n + ' source=' + x.source + ' ' + (e && e.message)) }
    }
    return first
  }
  function lineName(source){
    var l = lines.find(function(x){ return x.source === source })
    return (l && l.name) || ('线路 ' + source)
  }
  function noEpisode(source){
    fail('「' + lineName(source) + '」没有第 ' + ep + ' 集，请选其他线路' + (cur ? '，当前继续播放「' + lineName(cur.source) + '」' : ''), 'LINE_EMPTY')
  }
  function renderLines(){
    var box = $('lines'); box.textContent = ''
    lines.forEach(function(l){
      var b = document.createElement('button'); b.type = 'button'
      b.className = 'line-card' + (cur && l.source === cur.source ? ' on' : '')
      var dot = document.createElement('span'); dot.className = 'lc-dot'
      var name = document.createElement('span'); name.className = 'lc-name'
      name.textContent = l.name || ('线路 ' + l.source)
      b.appendChild(dot); b.appendChild(name)
      if (emptyLines[l.source]){
        var meta = document.createElement('span'); meta.className = 'lc-meta'
        meta.textContent = '没有第 ' + ep + ' 集'
        b.appendChild(meta)
      }
      b.onclick = function(){ selectLine(l.source) }
      box.appendChild(b)
    })
  }
  function nextEpOf(){
    for (var i = 0; i < eps.length; i++) if (eps[i] > ep) return eps[i]
    return null
  }
  function renderNextBtn(){
    var ic = art && art.template && art.template.$player && art.template.$player.querySelector('.next-ep-ic')
    var ctl = ic && ic.closest('.art-control')
    if (ctl) ctl.classList.toggle('next-off', nextEpOf() == null)
  }
  // 播放器内换集：整页跳转会退出全屏，所以复用换线路的同一台播放器（swapSource）原地换地址，
  // mp4 / HLS 互换、离线只播本机已下完的集也一样；只有播放器还没建起来时才整页跳转
  async function switchEp(n){
    if (!art || !cur) return goEp(n)
    slog('switch ep ' + ep + ' -> ' + n + ' in place')
    freezeFrame(art.video)
    stopSource()
    cur = null; bg = null; offlineAt = null
    try { art.video.pause(); art.video.removeAttribute('src'); art.video.load() } catch (e){ slog('episode detach ' + e.name) }
    if (cacheWorker) cacheWorker.postMessage({ type: 'stop' })
    ep = n
    thisStat = nextStat = null; cacheSkip = null; lastCacheStep = "idle"
    RESUME_KEY = 'player:resume:' + src + ':' + id + ':' + ep
    var q = new URLSearchParams(location.search); q.set('ep', String(n))
    history.replaceState(null, '', location.pathname + '?' + q.toString())
    if (art.option) art.option.id = src + ':' + id + ':' + ep
    ++lineRequest
    resolved = {}; emptyLines = {}; triedLines = {}; nextAsked = false; nextQueued = false; bootFirst = null; localOff = false
    clearFail()
    renderSources(); renderNextBtn()
    await boot(true)
  }
  function goEp(n){
    var q = new URLSearchParams({ src: src, id: id, ep: String(n) })
    if (bgmId) q.set('bgmId', String(bgmId))
    cancelBoot(); destroyPlayer(); location.search = '?' + q.toString()
  }
  function renderEps(){
    var box = $('eps'); box.textContent = ''
    if (!eps.length) return
    eps.forEach(function(n){
      var b = document.createElement('button'); b.type = 'button'
      b.className = 'ep-cell' + (n === ep ? ' on' : '') + (goodEps[n] ? ' good' : '')
      b.textContent = epLabels[n] || n
      if (epLabels[n]){ b.title = '第 ' + n + ' 个 · ' + epLabels[n]; b.classList.add('named') }
      b.onclick = function(){ if (n !== ep) goEp(n) }
      box.appendChild(b)
    })
  }
  // 服务端给的换源地址是按开页那一集算的（含合集偏移），播放器内换过集就按差值平移
  function sourceHref(href){
    if (ep === startEp) return href
    var u = new URL(href, location.href)
    u.searchParams.set('ep', String(Math.max(1, Number(u.searchParams.get('ep')) + ep - startEp)))
    return u.pathname + u.search
  }
  // 源切换：绑定表给的是旧播放页地址，这里只借它的 animeId 换成新页地址。
  function renderSources(){
    var box = $('sources'); box.textContent = ''
    sourceOptions.forEach(function(s){
      var b = document.createElement('button'); b.type = 'button'
      b.className = (s.active ? 'on' : '') + (!s.href ? ' unbound' : '')
      b.textContent = s.label + (!s.href ? ' · 未关联' : '')
      if (s.active) b.setAttribute('aria-current', 'true')
      // href 由服务端 playerSourceOptions 直接生成（已是 /api/player/page?src=&id=&ep=&bgmId=），原样跳。
      // 早先这里还按旧播放页的 animeId 参数重新拼，拼出来 id 为空 → 整页变成一行 JSON「animeId 不合法」。
      else if (s.href) b.onclick = function(){ cancelBoot(); destroyPlayer(); location.assign(sourceHref(s.href)) }
      else b.onclick = function(){ fail(s.label + ' 尚未关联，请回「我的追番」选择片源') }
      box.appendChild(b)
    })
  }
  function loadGoodEpisodes(){
    if (!bgmId) return Promise.resolve()
    return fetch('/api/tracks/' + bgmId + '/good-episodes', { cache: 'no-store' })
      .then(function(r){ return r.ok ? r.json() : null })
      .then(function(d){ if (!d) return; (d.goodEpisodes || []).forEach(function(n){ goodEps[n + epOffset] = true }); goodNotes = d.goodEpisodeNotes || {} })
      .catch(function(){})
  }
  var journalSnapshot = null, journalBusy = false, journalController = null, journalLeaving = false
  function renderJournal(){
    $('journal-save').textContent = journalBusy ? '处理中…' : '记到第 ' + ep + ' 集'
    $('journal-save').disabled = journalBusy || !journalSnapshot || ep <= journalSnapshot.episode
    $('journal-read').disabled = journalBusy
    $('journal-status').textContent = journalSnapshot ? ('手帐：' + journalSnapshot.title + ' · 第 ' + journalSnapshot.episode + ' 集') : ''
  }
  async function journalRequest(url, options){
    var ctl = new AbortController(); journalController = ctl
    var timer = setTimeout(function(){ ctl.abort() }, 10000)
    try {
      var response = await fetch(url, Object.assign({}, options, { signal: ctl.signal, cache: 'no-store' }))
      var data = await response.json()
      if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
      return data
    } finally { clearTimeout(timer); if (journalController === ctl) journalController = null }
  }
  async function readJournal(){
    if (!bgmId || !ARGS.ownerId || journalBusy) return
    journalBusy = true; journalSnapshot = null; $('journal-message').textContent = ''; renderJournal()
    try {
      var data = await journalRequest('/api/tracks/' + bgmId + '/playback-progress', {})
      if (data.ownerId !== ARGS.ownerId) throw new Error('账号已变化，请重新打开播放页')
      journalSnapshot = data
    } catch (e){
      if (!journalLeaving) $('journal-message').textContent = e.name === 'AbortError' ? '读取超时，请手动重新读取手帐' : e.message
      slog('journal read failed: ' + (e.stack || e.message))
    } finally { journalBusy = false; renderJournal() }
  }
  $('journal-read').onclick = readJournal
  $('journal-save').onclick = async function(){
    if (journalBusy || !journalSnapshot || ep <= journalSnapshot.episode) return
    var expected = journalSnapshot
    journalBusy = true; $('journal-message').textContent = ''; renderJournal()
    try {
      var saved = await journalRequest('/api/tracks/' + bgmId, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ episode: ep, playbackProgress: { ownerId: expected.ownerId, revision: expected.revision } }) })
      journalSnapshot = Object.assign({}, expected, { episode: saved.episode, revision: saved.revision })
      $('journal-message').textContent = '已记到手帐'
    } catch (e){
      journalSnapshot = null
      if (!journalLeaving) $('journal-message').textContent = e.name === 'AbortError' ? '保存结果未确认，请重新读取手帐' : e.message
      slog('journal save failed: ' + (e.stack || e.message))
    } finally { journalBusy = false; renderJournal() }
  }
  window.addEventListener('pagehide', function(){ journalLeaving = true; if (journalController) journalController.abort() })
  window.addEventListener('pageshow', function(){ journalLeaving = false })
  if (bgmId && ARGS.ownerId){ $('journal').hidden = false; readJournal() }
  function renderGoodNote(){
    var box = $('epgood')
    if (!goodEps[ep]){ box.classList.remove('show'); box.textContent = ''; return }
    box.textContent = goodNotes[ep - epOffset] ? ('这集我标过好看：' + goodNotes[ep - epOffset]) : '这集我标过好看，就是没留下备注'
    box.classList.add('show')
  }

  var epRequest = 0, bootController = null
  function cancelBoot(){
    epRequest++
    if (bootController) bootController.abort()
    bootController = null
  }
  function showCatalog(d){
    lines = d.lines || []; eps = d.eps || []; epLabels = d.epLabels || {}
    mergeSpeeds(d)
    cacheTitle = d.title || ''
    if (d.title){ $('ttl').textContent = d.title; document.title = d.title + ' · EP' + ep }
    renderEps(); renderLines(); renderGoodNote(); renderNextBtn()
  }
  async function boot(inPlace){
    cancelBoot()
    ++lineRequest
    clearFail()
    var req = epRequest, controller = bootController = new AbortController()
    // 原地换集：同一台播放器换地址（保住全屏），用户刚点了下一集所以直接播
    var start = inPlace === true
      ? function(pl){ if (req === epRequest) swapSource(pl, 0, true, '换集中') }
      // 整页打开一律不自动播：跳页后 iPhone 不认上一页那下点击，有声自动播会被拦，停在暂停上还一直转圈（真机 11-15 ep6）。
      // 续播只回到原时间点，等用户点播放
      : function(pl, at){ if (req === epRequest) mount(pl, at, false) }
    renderSources()
    $('epbadge').textContent = 'EP ' + ep + (epOffset && ep > epOffset ? ' · 本番第 ' + (ep - epOffset) + ' 集' : '')
    renderEps()
    void loadGoodEpisodes().then(function(){ if (req === epRequest){ renderEps(); renderGoodNote() } })
    var url = '/api/player/playlist?src=' + src + '&id=' + encodeURIComponent(id) + '&ep=' + ep
    var catalogReady = false
    async function readPlaylist(suffix){
      var r = await fetch(url + suffix, { cache: 'no-store', signal: controller.signal })
      if (req !== epRequest) return null
      var d = await r.json()
      if (req !== epRequest) return null
      if (!r.ok || d.error){
        if (!localOff && r.status >= 500 && !catalogReady && await bootOffline('playlist ' + r.status, start, req, false)) return null
        var stage = catalogReady ? '播放地址获取失败：' : '选集加载失败：'
        fail(stage + (d.error || r.status), d.code, boot)
        return null
      }
      return d
    }
    try {
      if (src === 'xifan'){
        var catalog = await readPlaylist('&catalog=1')
        if (!catalog || req !== epRequest) return
        showCatalog(catalog)
        catalogReady = true
        if (!localOff && await bootOffline('catalog cache hit', start, req, true)) return
        if (req !== epRequest) return
        if (!lines.length){ fail('该集暂无可用线路，请选其他集', 'LINE_EMPTY'); return }
      }
      var d = await readPlaylist('')
      if (!d || req !== epRequest) return
      showCatalog(d)
      var resume = takeResume()
      if (resume) slog('resume from ' + resume.t.toFixed(1) + (resume.playing ? ' (was playing)' : ''))
      bootFirst = d.first || null
      if (d.first) resolved[d.first.source] = d.first
      var have = catalogReady || localOff ? null : await findOffline()
      if (req !== epRequest) return
      if (have){
        slog('local done ep' + ep + ' from ' + have.meta.src + ':' + have.meta.id + ' hash=' + have.hash.slice(0, 8))
        localComplete = true
        start({ source: 0, kind: have.meta.kind || 'mp4', url: have.meta.key, localHash: have.hash }, resume ? resume.t : 0, !!(resume && resume.playing))
        queueNextEp()
        return
      }
      if (d.first){
        resolved[d.first.source] = d.first
        var pick = await pickFastest(d.first, ep, lines)
        if (req !== epRequest) return
        start(await prepareLocal(pick), resume ? resume.t : 0, !!(resume && resume.playing))
      }
      else fail('这一集解析不到 —— 可能还没更新，点上面别的集试试', 'LINE_EMPTY')
    } catch (e){
      if (req !== epRequest || controller.signal.aborted) return
      slog('boot failed stage=' + (catalogReady ? 'media' : 'catalog') + ' ' + (e.stack || e.name))
      if (!localOff && !catalogReady && await bootOffline('playlist request', start, req, false)) return
      if (!navigator.onLine){ fail('网络已断开，这一集没有下载到本机', 'OFFLINE', boot); return }
      fail((catalogReady ? '播放地址请求失败：' : '选集请求失败：') + (e && e.message || e), 'FETCH_FAILED', boot)
    } finally { if (req === epRequest) bootController = null }
  }
  ${statsScript}
  installStats()
  var lastCacheStep = 'idle'
  function reportLifecycle(event){
    var v = art && art.video
    slog('lifecycle '+event+' cache='+lastCacheStep+' route='+(cur ? cur.localHash ? 'local' : cur.viaServer ? 'relay' : 'other' : 'none')+
      ' t='+(v ? Math.floor(v.currentTime) : '-')+' age='+Math.round(performance.now()/1000))
  }
  window.addEventListener('pagehide',function(e){ reportLifecycle(e.persisted ? 'bfcache' : 'leave') })
  window.addEventListener('pageshow',function(e){ if (e.persisted) reportLifecycle('restored') })
  document.addEventListener('freeze',function(){ reportLifecycle('freeze') })
  if (document.wasDiscarded) reportLifecycle('discarded-reload')
  boot()
})()
</script>
</body>
</html>`
