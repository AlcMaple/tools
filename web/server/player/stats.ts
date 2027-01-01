export const statsStyle = `
.art-video-player .art-controls .art-control-play-stats {display:none}
.art-video-player:is(.art-fullscreen,.art-fullscreen-web,:fullscreen) .art-controls .art-control-play-stats {display:flex}
#ps-mini,#ps-detail {font-variant-numeric:tabular-nums;line-height:1.5;font-family:var(--font-body);text-align:left}
#ps-mini {position:absolute;z-index:35;top:10px;left:10px;color:#fff;background:rgba(15,22,30,.8);box-shadow:inset 0 0 0 1px #ffffff30;border-radius:10px;padding:6px 12px 10px;width:min(254px,90%);font-size:12px;pointer-events:none}
#ps-mini header,#ps-detail header,.ps-row {display:flex;align-items:center;justify-content:space-between;gap:8px}
#ps-mini button {background:none;color:#95e7df;font:inherit;border:0;cursor:pointer;min-height:32px;min-width:32px;pointer-events:auto}
#ps-mini button:focus-visible {outline:2px solid white}
#ps-mini header strong {margin-right:auto}
#ps-mini .ps-row span {color:#c5ccd5;flex-shrink:0}
#ps-mini .ps-row b,#ps-detail .ps-grid b {text-align:right;text-wrap:balance}
#ps-detail {margin-top:16px;padding:16px 20px;border:1.5px solid var(--line-strong);border-radius:var(--r-card);background:var(--paper);box-shadow:var(--shadow-1);font-size:13px;color:var(--ink)}
#ps-detail header {flex-wrap:wrap}
#ps-detail h2 {margin:0 auto 0 0}
#ps-route {color:var(--teal);margin:12px 0;overflow-wrap:anywhere}
.ps-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:8px 24px}
#ps-detail .ps-row {border-bottom:1px dashed var(--line);padding:6px 0}
#ps-detail .ps-row span {color:var(--ink-sub)}
#ps-detail .ps-grid {margin-top:14px}
#ps-detail .ps-grid:first-of-type {margin-top:0}
.ps-stream {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:12px}
.ps-stream .ps-row {background:var(--teal-wash);border-radius:var(--r-card);padding:10px 14px!important;display:grid;gap:4px;border:0!important}
.ps-stream b {font:20px var(--font-hand);color:var(--teal);display:flex;align-items:baseline;flex-wrap:wrap;gap:0 8px}
.ps-stream small {font:600 14px var(--font-body);white-space:nowrap}
.ps-rates {grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr))}
.ps-rates .ps-row {flex-wrap:wrap}
.ps-rates b {margin-left:auto}
.ps-job {margin-top:14px}
.ps-job .ps-row {flex-wrap:wrap}
.ps-job progress {display:block;width:100%;height:6px;background:var(--paper-2);border:0;border-radius:8px;overflow:hidden}
.ps-job progress[hidden] {display:none}
.ps-job progress::-webkit-progress-bar {background:var(--paper-2)}
.ps-job progress::-webkit-progress-value {background:var(--teal-mid)}
.ps-job progress::-moz-progress-bar {background:var(--teal-mid)}
@media(max-width:600px){
  #ps-mini {top:4px;left:4px;font-size:11px;padding:2px 8px 5px;width:min(228px,92%)}
  #ps-detail {padding:12px}
}
`

const row = (label: string, key: string) =>
  '<div class="ps-row"><span>' + label + '</span><b data-ps="' + key + '">—</b></div>'
const job = (label: string, key: string) =>
  '<div class="ps-job">' + row(label,key) + '<progress hidden aria-label="'+label+'" id="ps-'+key+'"></progress></div>'

export const statsMarkup = `
<aside id="ps-mini" hidden aria-label="简洁播放统计">
  <header><strong>播放统计</strong><button id="ps-more">详情</button><button id="ps-x" aria-label="关闭播放统计">×</button></header>
  ${row('播放接收','receive')}${row('前方缓冲','ahead')}${row('本集','current')}${row('下集','next')}
</aside>
<section id="ps-detail" hidden aria-label="详细播放统计">
  <header><h2 class="title-sketch section-title">播放统计</h2><button id="ps-less" class="btn btn-sm">简洁</button><button id="ps-close" class="btn btn-sm btn-ghost">关闭</button></header>
  <div id="ps-route"></div>
  <div class="ps-stream">
    ${row('服务器下载 · 近 5 秒','incoming')}${row('服务器转发 · 近 5 秒','outgoing')}${row('播放接收 · 近 5 秒','receive')}
  </div>
  <div class="ps-grid ps-rates">${row('前方缓冲','ahead')}${row('近期分片 · 1 倍速用量','demand')}</div>
  ${job('本集缓存','current')}${job('下一集缓存','next')}
  <div class="ps-grid">
    ${row('分辨率','size')}${row('起播等待','startup')}${row('本段卡顿','stalls')}${row('最长卡顿','longest')}
  </div>
</section>`

export const statsScript = `
  var thisStat, nextStat, cacheSkip, transferId, serverRates, failedPoll, nextPoll, polling
  var receivedParts = [], recentFragments = [], hlsObserved = false
  // 按已入缓冲的主片字节和时长加权，排除初始化数据和重传流量
  function recordFragment(frag){
    if (frag.type !== 'main' || typeof frag.sn !== 'number' || !(frag.duration > 0) || !frag.stats || !(frag.stats.loaded > 0)) return
    if (recentFragments.length && frag.sn !== recentFragments[recentFragments.length - 1].sn + 1) recentFragments = []
    recentFragments.push({ sn: frag.sn, bytes: frag.stats.loaded, duration: frag.duration })
    if (recentFragments.length > 5) recentFragments.shift()
  }
  function beginTransfer(pl){
    serverRates = null; failedPoll = false; nextPoll = 0; receivedParts = []; recentFragments = []; hlsObserved = false
    transferId = pl.kind === 'hls' && !pl.localHash && (src !== 'girigiri' || pl.viaServer) && window.crypto && crypto.randomUUID ? crypto.randomUUID().replace(/-/g,'') : ''
    if (nextStat && nextStat.state !== '已完成' && !(bg && bg.job && bg.job.hash === nextStat.hash)) nextStat.state = '换线已停止'
    if (pl.localJob) thisStat = {hash:pl.localHash,state:'准备中'}
    else if (pl.localHash) thisStat = {hash:pl.localHash,state:'已完成'}
    else if (thisStat && thisStat.state !== '已完成' && thisStat.state !== '失败' && !(bg && bg.job && bg.job.hash === thisStat.hash)) thisStat = null
  }
  function trackCache(m){
    if (!m.hash) return
    var task = thisStat && m.hash === thisStat.hash ? thisStat : nextStat && m.hash === nextStat.hash ? nextStat : null
    if (!task) return
    if (m.type === 'start'){
      task.at = 0; task.speed = null
      task.state = '下载中'
      task.n = m.kind === 'hls' ? m.segs.length : Math.ceil(m.total/m.chunk)
      task.total = m.total; task.chunk = m.chunk
      task.have = m.have.length; task.tail = m.have.includes(task.n-1)
      task.bytes = m.haveBytes
    } else if (m.type === 'progress'){
      task.have = m.have; task.bytes = m.haveBytes
      if (m.chunk === task.n-1) task.tail = true
    } else if (m.type === 'throughput'){
      task.speed = m.bytesPerSecond; task.at = performance.now()
    } else if (m.type === 'complete'){
      task.state = '已完成'; task.bytes = m.total; task.have = task.n
    } else if (m.type === 'failed') task.state = '失败'
  }
  function observeReceive(xhr,gen){
    var last = 0
    function record(e){
      if (generation !== gen || e.loaded <= last) return
      var now = performance.now()
      receivedParts = receivedParts.filter(function(p){return now-p.at < 5000})
      receivedParts.push({at:now,bytes:e.loaded-last})
      last = e.loaded
    }
    xhr.addEventListener('progress',record)
    xhr.addEventListener('load',record)
  }
  async function readRates(now){
    if (!transferId || !hlsObserved || failedPoll || polling || now < nextPoll || !navigator.onLine) return
    var gen = generation, ctrl = new AbortController()
    polling = ctrl
    nextPoll = now+5000
    var signal = mediaOwner.signal
    function cancel(){ ctrl.abort() }
    signal.addEventListener('abort',cancel,{once:true})
    var deadline = setTimeout(function(){ctrl.abort('deadline')},4000)
    try {
      var r = await fetch('/api/player/transfer',{headers:{'X-Playback-Id':transferId},cache:'no-store',signal:ctrl.signal})
      if (!r.ok) throw Error('HTTP '+r.status)
      var d = await r.json()
      if (gen === generation && !ctrl.signal.aborted) serverRates = d.rates && Object.assign({at:performance.now()},d.rates)
    } catch (e){
      if (gen === generation && (!ctrl.signal.aborted || ctrl.signal.reason === 'deadline')){
        serverRates = null; failedPoll = true; slog('transfer stats '+e.message)
      }
    } finally {
      signal.removeEventListener('abort',cancel)
      clearTimeout(deadline)
      if (polling === ctrl) polling = null
    }
  }
  // 采样值为字节/秒，两种十进制单位分别从原值换算，避免拿取整后的 KB/s 再算带宽
  function speed(n){
    var mbps = n * 8 / 1e6
    return (n > 0 && n < 1000 ? '<1' : Math.round(n / 1000)) + ' KB/s · ' +
      (mbps > 0 && mbps < .01 ? '<0.01' : mbps.toFixed(2)) + ' Mbps'
  }
  function installStats(){
    var mini = $('ps-mini'), detail = $('ps-detail'), toggle = $('ps-toggle')
    var mode = 0, timer
    function field(key, value, short){
      ;[mini, detail].forEach(function(panel){
        var el = panel.querySelector('[data-ps="'+key+'"]')
        if (!el) return
        el.parentElement.style.display = value == null ? 'none' : ''
        var text = panel === mini && short ? short : value || '—'
        if (el.textContent === text) return
        if (panel === detail && (key === 'incoming' || key === 'outgoing' || key === 'receive') && text.endsWith(' Mbps')){
          var divider = text.indexOf(' · ')
          el.textContent = text.slice(0, divider)
          var secondary = document.createElement('small')
          secondary.textContent = text.slice(divider)
          el.appendChild(secondary)
        } else el.textContent = text
      })
    }
    function seconds(ms){ return ms < 0 ? '—' : (ms/1000).toFixed(1)+' 秒' }
    function mb(n){ return (n/1e6).toFixed(1)+' MB' }
    function displayJob(key,task,empty){
      var bar = $('ps-'+key)
      bar.hidden = !task || !task.n
      if (!task){ field(key,empty); return }
      var state = task.state
      if (bg && bg.job && bg.job.hash === task.hash && !bg.on && state !== '失败') state = '为播放让速'
      var text = [state], short = state
      if (task.n){
        bar.max = task.n; bar.value = task.have
        var pct = Math.floor(task.have*100/task.n)+'%'
        if (task.total){
          var bytes = task.have*task.chunk-(task.tail ? task.n*task.chunk-task.total : 0)
          text.push(mb(bytes)+' / '+mb(task.total))
        } else {
          text.push(task.have+' / '+task.n+' 片')
          if (task.bytes != null) text.push(mb(task.bytes))
        }
        if (state === '下载中') short = pct
      } else if (task.bytes != null) text.push(mb(task.bytes))
      if (state === '下载中' && task.speed != null && performance.now()-task.at < 6500){
        text.push(speed(task.speed)); short += ' '+speed(task.speed)
      }
      field(key,text.join(' · '),short)
    }
    function render(){
      var root = $('art').querySelector('.art-video-player')
      if (!mode || document.hidden || !root || !art || !cur){
        mini.hidden = detail.hidden = true
        return
      }
      if (mini.parentElement !== root) root.appendChild(mini)
      var full = art.fullscreen || art.fullscreenWeb
      mini.hidden = mode === 2 && !full
      detail.hidden = !mini.hidden
      $('ps-more').hidden = !!full
      var v = art.video, now = performance.now()
      var bytes = receivedParts.reduce(function(n,p){return n+(now-p.at < 5000 ? p.bytes : 0)},0)
      field('receive',cur.localHash ? '本机读取' : !hlsObserved ? '暂无采样' : bytes ? speed(bytes/5) : '暂无传输')
      field('ahead',aheadOf(v).toFixed(1)+' 秒')
      var enabled = cacheEnabled()
      displayJob('current',thisStat,cacheSkip || (enabled ? '未启动' : '未开启'))
      displayJob('next',nextStat,eps.indexOf(ep+1)<0 ? '没有下一集' : !enabled ? '未开启' :
        thisStat && thisStat.state !== '失败' && thisStat.state !== '已完成' ? '等待本集完成' : '未启动')
      if (detail.hidden) return
      var duration = recentFragments.reduce(function(n,p){return n+p.duration},0)
      field('demand',duration ? speed(recentFragments.reduce(function(n,p){return n+p.bytes},0)/duration) : cur.kind === 'hls' ? '—' : null)
      void readRates(now)
      ;['incoming','outgoing'].forEach(function(k){
        field(k,!transferId ? null : !navigator.onLine ? '离线' : failedPoll ? '采集失败' : serverRates && now-serverRates.at < 7500 ? speed(serverRates[k]) : '暂无采样')
      })
      var route = cur.localHash ? '本地缓存' : src === 'girigiri' && cur.kind === 'hls' && !cur.viaServer ? '源站直连' : '本站中转'
      $('ps-route').textContent = [src === 'xifan' ? '稀饭' : src === 'girigiri' ? 'Girigiri' : src, '第 '+ep+' 集',cur.source ? lineName(cur.source) : '', cur.kind.toUpperCase(),route].filter(Boolean).join('  ·  ')
      field('size',v.videoWidth ? v.videoWidth+' × '+v.videoHeight : '—')
      field('startup',qos ? seconds(qos.startupMs) : '—')
      field('stalls',qos ? qos.stalls+' 次 · '+seconds(qos.stallMs) : '—')
      field('longest',qos ? seconds(qos.longest) : '—')
    }
    function show(next){
      mode = next
      clearInterval(timer)
      if (mode !== 2 || document.hidden){
        if (polling) polling.abort()
        serverRates = null
      }
      toggle.setAttribute('aria-expanded',String(!!mode))
      if (mode && !document.hidden) timer = setInterval(render,1000)
      render()
    }
    toggle.onclick = function(){ if (mode || (art && cur)) show(mode ? 0 : 1) }
    mini.onclick = function(e){e.stopPropagation()}
    $('ps-more').onclick = function(){ show(2) }
    $('ps-less').onclick = function(){ show(1) }
    $('ps-x').onclick = $('ps-close').onclick = function(){ show(0) }
    document.addEventListener('visibilitychange',function(){ show(mode) })
    document.addEventListener('fullscreenchange',render)
  }
`
