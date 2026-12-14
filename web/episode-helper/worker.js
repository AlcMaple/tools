function readOfficialLinks(id) {
  const page = new URL(location.href)
  if (page.origin !== 'https://hanime1.me' || page.pathname !== '/download' ||
    page.searchParams.getAll('v').join(',') !== id) return []
  const links = []
  for (const button of document.querySelectorAll('tr [data-url]')) {
    if (button.closest('[disabled], [aria-disabled="true"]') || !button.getClientRects().length ||
      getComputedStyle(button).visibility !== 'visible') continue
    const height = button.closest('tr').innerText.match(/\b(\d{3,4})\s*p\b/i)
    if (height) links.push({ url: button.dataset.url, height: Number(height[1]) })
  }
  return links
}

function validMedia({ url, height }, id) {
  if (!URL.canParse(url)) return false
  const u = new URL(url)
  const file = u.pathname.match(/^\/(\d+)(?:-(?:sc|tc))?-(\d{3,4})p\.mp4$/i)
  return u.protocol === 'https:' && !u.port && !u.username && !u.password &&
    /^vdownload(?:-\d+)?\.hembed\.com$/.test(u.hostname) &&
    file?.[1] === id && Number(file[2]) === height && !!u.searchParams.get('secure')
}

function expires(url) {
  const p = new URL(url).searchParams
  const seconds = Number(p.get('expires') || p.get('exp') || p.get('e') || p.get('secure')?.split(',')[1])
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 0
}

async function ready(page, signal, label) {
  await new Promise((resolve, reject) => {
    function finish(message) {
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(updated)
      chrome.tabs.onRemoved.removeListener(removed)
      signal.removeEventListener('abort', abort)
      if (message) reject(new Error(message))
      else resolve()
    }
    function abort() { finish('已取消') }
    function removed(tabId) { if (tabId === page.id) finish(label + '已关闭') }
    function updated(tabId, change) {
      if (tabId === page.id && change.status === 'complete') finish()
    }
    const timer = setTimeout(() => finish(label + '加载超时'), 30000)
    chrome.tabs.onUpdated.addListener(updated)
    chrome.tabs.onRemoved.addListener(removed)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) return abort()
    chrome.tabs.get(page.id).then(tab => updated(tab.id, tab), () => removed(page.id))
  })
  signal.throwIfAborted()
}

async function resolvePage(id, signal, downloadName) {
  const page = await chrome.tabs.create({ url: 'https://hanime1.me/download?v=' + id, active: false })
  let keep = false
  try {
    await ready(page, signal, "官方下载页")
    const [frame] = await chrome.scripting.executeScript({ target: { tabId: page.id }, func: readOfficialLinks, args: [id] })
    signal.throwIfAborted()
    const best = frame.result.filter(item => validMedia(item, id) &&
      (!expires(item.url) || expires(item.url) > Date.now())).sort((a, b) => b.height - a.height)[0]
    if (!best) {
      keep = true
      await chrome.tabs.update(page.id, { active: true })
      throw new Error('未找到可用的 MP4，已停止，请查看官方下载页')
    }
    if (downloadName) {
      const filename = new URL(best.url).pathname.split('/').pop()
      await clickDownload(page, 'https://hanime1.me/download?v=' + id, best.url, filename, signal)
      keep = true
    }
    return best
  } finally {
    if (!keep) await chrome.tabs.remove(page.id).catch(error => console.warn('关闭下载页失败', error.name))
  }
}

// 会话存储只供扩展使用，后台休眠不会清空，退出浏览器后不保留签名
const cache = chrome.storage.session
let nextCleanup = 0
async function cached(key, id) {
  const now = Date.now()
  if (now >= nextCleanup) {
    const entries = await cache.get(null)
    const stale = Object.keys(entries).filter(k => k.startsWith('episode:') && !(expires(entries[k].url) > now))
    if (stale.length) await cache.remove(stale)
    nextCleanup = now + 3600000
  }
  const item = (await cache.get(key))[key]
  if (!item) return
  if (validMedia(item, id) && expires(item.url) > now) return item
  await cache.remove(key)
}
let nextAt = 0
function cooldown(signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, Math.max(0, nextAt - Date.now()))
    function abort() { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
  })
}

async function official(id, scope, signal, downloadName) {
  const key = 'episode:' + scope + ':' + id
  // 下载需要当集的真实来源页，只有复制链接可以省去打开页面
  const hit = !downloadName && await cached(key, id)
  signal.throwIfAborted()
  if (hit) return hit
  await cooldown(signal)
  signal.throwIfAborted()
  try {
    const result = await resolvePage(id, signal, downloadName)
    if (expires(result.url) > Date.now()) {
      try { await cache.set({ [key]: result }) }
      catch (error) { console.warn('临时链接缓存写入失败', error.name) }
    }
    return result
  } finally {
    nextAt = Date.now() + 4000 + Math.floor(Math.random() * 2001)
  }
}

async function clickDownload(page, source, url, filename, signal) {
  const target = { tabId: page.id }
  const [prepared] = await chrome.scripting.executeScript({
    target, args: [source, filename],
    func: (source, filename) => {
      if (location.href !== source) return false
      document.title = filename.replace(/\.[^.]+$/, '')
      return true
    },
  })
  if (!prepared?.result) throw new Error('下载页地址已变化')
  await new Promise(resolve => setTimeout(resolve, 350))
  signal.throwIfAborted()
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId: page.id, documentIds: [prepared.documentId] },
    args: [source, url, filename],
    func: (source, url, filename) => {
      if (location.href !== source) return false
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.textContent = filename
      link.hidden = true
      document.body.append(link)
      try { link.click() } finally { link.remove() }
      setTimeout(() => window.close(), 90000)
      return true
    },
  })
  if (!frame?.result) throw new Error('下载页地址已变化')
}

// 每集使用独立的 HTTPS 发起页，避免下次导航打断慢响应，也让下载管理器读到对应集名
async function dispatch(url, filename, signal) {
  const source = 'https://anime.alcmaple.cn/episode-download.html'
  const page = await chrome.tabs.create({ url: source, active: false })
  let sent = false
  const close = () => chrome.tabs.remove(page.id).catch(error => console.warn('关闭分集页失败', error.name))
  signal.addEventListener('abort', close, { once: true })
  try {
    await ready(page, signal, '分集下载页')
    await clickDownload(page, source, url, filename, signal)
    sent = true
  } finally {
    signal.removeEventListener('abort', close)
    if (!sent && !signal.aborted) await close()
  }
}

async function processBatch(port, request, signal) {
  const { entries, scope, copy } = request
  if (!Array.isArray(entries) || !entries.length || entries.length > 5000 || typeof copy !== 'boolean' ||
    typeof scope !== 'string' || scope.length > 64) throw new Error('无效的分集任务')
  let lastDispatch = 0
  for (const { id, direct, name } of entries) {
    signal.throwIfAborted()
    if (typeof name !== 'string' || /[\\/:*?"<>|\x00-\x1f]/.test(name) ||
      !/\.(mp4|webm|mkv|mov|avi|m4v|flv|ts|zip|rar|7z)$/i.test(name)) throw new Error('文件名不正确')
    let url
    if (direct) {
      if (!URL.canParse(direct)) throw new Error('直链格式不正确')
      const u = new URL(direct)
      if (u.protocol !== 'https:' || u.username || u.password) throw new Error('直链需使用 HTTPS')
      url = u.href
    } else {
      if (typeof id !== 'string' || !/^[1-9]\d{0,15}$/.test(id) || !name.endsWith('.mp4')) throw new Error('分集编号或文件名不正确')
      const result = await official(id, scope, signal, request.dispatch === true ? name : undefined)
      url = result.url
    }
    signal.throwIfAborted()
    if (request.dispatch === true) {
      // 命中缓存时也给下载管理器留出接管时间
      const delay = lastDispatch + 2000 - performance.now()
      if (direct && delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      signal.throwIfAborted()
      if (direct) await dispatch(url, name, signal)
      lastDispatch = performance.now()
      if (!signal.aborted) port.postMessage({ sent: true, original: new URL(url).pathname.split('/').pop() })
    } else if (copy) {
      port.postMessage({ url })
    } else throw new Error('请刷新番外小站后再下载')
  }
}

// 整季共用一个端口，标签页之间按提交顺序执行，断开即取消剩余集数
let tail = Promise.resolve()
chrome.runtime.onConnectExternal.addListener(port => {
  if (port.sender.origin !== 'https://anime.alcmaple.cn' || port.sender.frameId !== 0) return port.disconnect()
  const ctl = new AbortController()
  port.onDisconnect.addListener(() => ctl.abort())
  let used = false
  port.onMessage.addListener(request => {
    if (used) return
    used = true
    if (request?.checkVersion === true) {
      port.postMessage({ version: chrome.runtime.getManifest().version })
      return
    }
    tail = tail.then(async () => {
      if (ctl.signal.aborted) return
      try {
        await processBatch(port, request, ctl.signal)
      } catch (error) {
        if (!ctl.signal.aborted) {
          const message = /^[\u4e00-\u9fff]/.test(error.message) ? error.message : '读取官方下载页失败'
          try { port.postMessage({ error: message }) } catch { ctl.abort() }
        }
      }
    })
  })
})
