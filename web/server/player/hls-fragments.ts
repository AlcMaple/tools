// 播放页是带 nonce 的独立 HTML，和 stats.ts 一样随页面下发
export const fragmentScript = `
  var fragmentFlow = null, hlsStopped = false, pendingCacheReads = 0
  function observeCacheRead(xhr, gen){
    pendingCacheReads++
    xhr.addEventListener('loadend', function(){
      if (gen === generation) pendingCacheReads--
    }, { once: true })
  }
  // hls.js 即使把请求重试次数设为 0，也可能在分片失败后切到另一个码率再取
  function fragmentErrorController(){
    return class extends Hls.DefaultConfig.errorController {
      onErrorOut(event, data){
        if (data.type === 'networkError' && (data.details === 'fragLoadError' || data.details === 'fragLoadTimeOut')){
          data.errorAction = undefined
          data.fatal = true
        }
        super.onErrorOut(event, data)
      }
    }
  }
  function fragmentLoader(gen){
    var Base = Hls.DefaultConfig.loader, owner = mediaOwner.signal
    var flow = fragmentFlow = { waiting: 0, failed: false, rejected: false, partial: new Map(), active: new Map() }
    return function(config){
      var self = this, inner, callbacks, timer, idle, onProgress, retried = false
      var status, expected, media, upstream, received, started, last, first, contentRange
      var incident = Date.now().toString(36) + Math.random().toString(36).slice(2,8)
      var ctrl = new AbortController(), waiting = false
      function waitForResponse(on){
        if (waiting === on) return
        waiting = on
        flow.waiting += on ? 1 : -1
      }
      function current(){ return gen === generation && !owner.aborted && !ctrl.signal.aborted }
      function setup(xhr, url){
        // hls.js 报超时前会先 abort，届时 xhr.status 会归零
        xhr.addEventListener('readystatechange', function(){
          if (xhr.readyState !== 2 || !current()) return
          status = xhr.status
          xhr.mtStatus = status
          if (cur.viaServer || src === 'xifan') xhr.mtUpstream = Number(xhr.getResponseHeader('X-Upstream-Status'))
          if (status >= 400 || xhr.mtUpstream >= 400) flow.rejected = flow.failed = true
          upstream = xhr.mtUpstream
          contentRange = xhr.getResponseHeader('Content-Range')
          if (contentRange) contentRange = contentRange.replace(/^bytes /i, '')
          expected = Number(xhr.getResponseHeader('Content-Length'))
          xhr.mtExpected = expected
          media = /^(?:(?:audio|video)\\/|(?:application|binary)\\/(?:octet-stream|mp2t)(?:;|$))/i.test(xhr.getResponseHeader('Content-Type'))
        })
        xhr.addEventListener('progress', function(e){
          if (!current() || status < 200 || status >= 300 || !e.loaded) return
          if (e.loaded > received){
            received = e.loaded
            last = performance.now()
            if (first == null) first = last
          }
          if (!retried) waitForResponse(false)
          onProgress(xhr, e.loaded)
        })
        return config.xhrSetup(xhr, url)
      }
      function create(){
        received = status = expected = 0
        first = last = upstream = contentRange = null
        media = false
        inner = new Base(Object.assign({}, config, { xhrSetup: setup }))
        self.stats = inner.stats
      }
      create()
      self.load = function(ctx, cfg, cbs){
        self.context = ctx; callbacks = cbs
        var whole = !ctx.part && !ctx.rangeEnd && ctx.frag.sn !== 'initSegment' && !ctx.frag.encrypted
        waitForResponse(true)
        owner.addEventListener('abort', self.destroy, { once: true })
        flow.active.set(self, record)
        function record(reason, action){
          var now = performance.now()
          slog('hls-frag incident=' + incident + ' attempt=' + (retried ? 2 : 1) + ' reason=' + reason + ' action=' + action
            + ' src=' + src + ' id=' + id + ' ep=' + ep + ' line=' + cur.source + ' sn=' + ctx.frag.sn
            + ' route=' + (cur.localHash ? 'local' : src === 'girigiri' && !cur.viaServer ? 'direct' : 'relay')
            + ' transfer=' + (transferId ? transferId.slice(0,12) : '-') + ' owner=hls'
            + ' range=' + (ctx.rangeEnd ? (ctx.rangeStart || 0) + '-' + (ctx.rangeEnd-1) : 'none')
            + ' contentRange=' + (contentRange || '-') + ' status=' + (status || '-') + ' upstream=' + (upstream || '-')
            + ' media=' + Number(media) + ' whole=' + Number(whole) + ' online=' + Number(navigator.onLine) + ' rejected=' + Number(flow.rejected)
            + ' progressBytes=' + received + ' loaderBytes=' + self.stats.loaded + ' expected=' + (expected || '-')
            + ' firstMs=' + (first == null ? '-' : Math.round(first-started)) + ' idleMs=' + (last == null ? '-' : Math.round(now-last))
            + ' elapsedMs=' + Math.round(now-started) + ' ' + bufferSnapshot(art.video) + ' at=' + Date.now())
        }
        function failFragment(res, net, reason){
          if (!current()) return
          record(reason || ('error-' + res.code), 'stop')
          flow.failed = true
          cbs.onError(res, ctx, net, self.stats)
        }
        function interrupted(loaded){
          // 只凭 status=0 或超时无法排除拒绝。必须在中断前看见 200，并且确实收到了部分媒体
          return whole && status === 200 && media && Number.isSafeInteger(expected) && loaded > 0 && loaded < expected
        }
        // 与本机下载器相同，连续 20 秒没有新字节才算停传。仍在下载时保留整片时限
        onProgress = function(xhr, loaded){
          clearTimeout(idle)
          if (!interrupted(loaded)) return
          flow.partial.set(self, performance.now())
          idle = setTimeout(function(){
            if (!current() || xhr.readyState !== 3 || !interrupted(self.stats.loaded)) return
            inner.destroy()
            repair(xhr, 'idle')
          }, 20000)
        }
        async function repair(net, reason){
          var error = { code: 0, text: '视频分片不完整' }
          clearTimeout(idle)
          flow.partial.delete(self)
          waitForResponse(true)
          if (retried || flow.failed || status !== 200 || !navigator.onLine || offlineAt !== null) return failFragment(error, net, reason)
          record(reason, 'check')
          try {
            var health = await checkConnection(ctrl.signal)
            if (!current()) return
            if (!health.ok){ slog('hls connectivity HTTP ' + health.status); return failFragment(error, net, 'health-' + health.status) }
          } catch (e){
            if (!current()) return
            slog('hls connectivity ' + (e.stack || e.message))
            return failFragment(error, net, 'health-failed')
          }
          timer = setTimeout(function(){
            if (!current()) return
            if (flow.failed || !navigator.onLine || offlineAt !== null) return failFragment(error, net, 'retry-blocked')
            record(reason, 'retry')
            retried = true
            inner.destroy()
            create()
            ctx.frag.stats = self.stats
            // 仅完整返回的坏 TS 需要避开坏缓存，传输中断保留原地址和签名
            var url = reason === 'ts' ? ctx.url + (ctx.url.indexOf('?') < 0 ? '?' : '&') + '_mt=' + Date.now() : ctx.url
            start(Object.assign({}, ctx, { url: url }))
          }, 500 + Math.random() * 750)
        }
        function start(request){
          started = performance.now()
          inner.load(request, Object.assign({}, cfg), {
            onTimeout: function(stats, c, net){
              if (!current()) return
              if (status >= 400) return failFragment({ code: status, text: 'HTTP ' + status }, net)
              if (interrupted(self.stats.loaded)) return repair(net, 'timeout')
              record('timeout', 'stop')
              flow.failed = true
              cbs.onTimeout(stats, ctx, net)
            },
            onError: function(res, c, net){
              if (!current()) return
              if (!res.code && status >= 400) res.code = status
              if (!res.code && interrupted(self.stats.loaded)) return repair(net, 'disconnect')
              failFragment(res, net)
            },
            onSuccess: function(res, stats, c, net){
              if (!current()) return
              var d = res.data
              // 默认 loader 会先 onProgress 再 onSuccess，校验前不能把残片交给解码器
              if (whole && d.byteLength >= 188 && d.byteLength % 188 !== 0 && new Uint8Array(d, 0, 1)[0] === 0x47){
                if (status === 200 && media) return repair(net, 'ts')
                return failFragment({ code: 0, text: '视频分片不完整' }, net)
              }
              if (retried) record('complete', 'recovered')
              if (cbs.onProgress) cbs.onProgress(stats, ctx, d, net)
              if (current()) cbs.onSuccess(res, stats, ctx, net)
            }
          })
        }
        start(ctx)
      }
      self.destroy = function(){
        if (ctrl.signal.aborted) return
        waitForResponse(false)
        flow.partial.delete(self)
        flow.active.delete(self)
        callbacks = null
        clearTimeout(timer)
        clearTimeout(idle)
        owner.removeEventListener('abort', self.destroy)
        ctrl.abort()
        inner.destroy()
      }
      self.abort = function(){
        if (!callbacks) return
        var cbs = callbacks
        self.destroy()
        self.stats.aborted = true
        if (cbs.onAbort) cbs.onAbort(self.stats, self.context, null)
      }
      self.getCacheAge = function(){ return inner.getCacheAge ? inner.getCacheAge() : null }
      self.getResponseHeader = function(n){ return inner.getResponseHeader ? inner.getResponseHeader(n) : null }
    }
  }
`
