import { useEffect, useRef, useState } from 'react'
import { namedFile, type NamedFile } from '../shared/named-download'
import { toast } from './Toast'

interface Entry { episode: number; url: string; page: boolean; quality?: string }
interface Result { url: string; error?: string }
interface Port {
  postMessage: (data: object) => void
  disconnect: () => void
  onMessage: { addListener: (fn: (data: Result) => void) => void }
  onDisconnect: { addListener: (fn: () => void) => void }
}
type Browser = { chrome?: { runtime?: { connect: (id: string) => Port; lastError?: unknown } } }

function request(scope: string, title: string, entries: Entry[], signal: AbortSignal,
  onEntry: (url: string) => Promise<void>): Promise<void> {
  const runtime = (window as Browser).chrome?.runtime
  const missing = '请安装或更新分集下载扩展，然后刷新本页'
  if (!runtime?.connect) throw new Error(missing)
  const items = entries.map(entry => ({
    id: entry.page ? new URL(entry.url).searchParams.get('v') : undefined,
    direct: entry.page ? undefined : entry.url,
    name: namedFile(title, entry.episode, entry.url, entry.quality).name,
  }))
  return new Promise((resolve, reject) => {
    const port = runtime.connect('pekfpndmbjdgedhdlekedlfjilmgjake')
    let done = false, count = 0
    let queue = Promise.resolve()
    const abort = () => finish('已取消')
    // 排队期间也要保持 MV3 的任务端口存活，不向片源发送请求
    const timer = setInterval(() => {
      try { port.postMessage({ keepAlive: true }) } catch { finish(missing) }
    }, 20000)
    function finish(error?: string) {
      if (done) return
      done = true
      clearInterval(timer)
      signal.removeEventListener('abort', abort)
      port.disconnect()
      if (error) reject(new Error(error))
      else resolve()
    }
    signal.addEventListener('abort', abort, { once: true })
    port.onDisconnect.addListener(() => { void runtime.lastError; finish(missing) })
    port.onMessage.addListener(data => {
      if (done || signal.aborted) return
      if (data.error) return finish(data.error)
      if (typeof data.url !== 'string' || !data.url) return finish(missing)
      queue = queue.then(async () => {
        if (done || signal.aborted) return
        await onEntry(data.url)
        if (++count === items.length) finish()
      }).catch((error: Error) => finish(error.message))
    })
    try { port.postMessage({ scope, entries: items, copy: true }) } catch { finish(missing) }
  })
}

function resolvedFile(title: string, entry: Entry, url: string): NamedFile {
  const source = new URL(url)
  if (source.protocol !== 'https:' || source.username || source.password) throw new Error('下载链接格式不正确')
  const height = entry.page && source.pathname.match(/-(\d{3,4})p\.mp4$/i)?.[1]
  return namedFile(title, entry.episode, source.href, height ? height + 'P' : entry.quality)
}

// 取址可能比浏览器的点击授权持续更久，整季共用用户这一次点击打开的目标页
function downloadTarget() {
  const target = 'episode-' + crypto.randomUUID()
  const tab = window.open('', target)
  if (!tab) throw new Error('请允许本站打开下载窗口')
  tab.opener = null
  tab.document.title = '正在准备下载'
  tab.document.body.textContent = '正在准备下载…'
  const initial = tab.document
  let nextAt = 0
  return {
    async start(file: NamedFile, signal: AbortSignal) {
      // 缓存命中会连续回传，过快复用同一导航目标会取消尚未收到响应头的上一集
      const wait = nextAt - performance.now()
      if (wait > 0) await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', abort)
          resolve()
        }, wait)
        function abort() { clearTimeout(timer); reject(signal.reason) }
        signal.addEventListener('abort', abort, { once: true })
      })
      signal.throwIfAborted()
      if (tab.closed) throw new Error('下载窗口已关闭')
      initial.title = file.name
      initial.body.textContent = file.name
      const a = document.createElement('a')
      a.href = file.url
      a.download = file.name
      a.target = target
      a.referrerPolicy = 'no-referrer'
      a.textContent = file.name
      a.hidden = true
      document.body.append(a)
      try { a.click() } finally { a.remove() }
      nextAt = performance.now() + 4000
    },
    close() {
      // 跨域文件若由浏览器直接打开，保留已经导航过去的页面
      setTimeout(() => {
        if (!tab.closed && initial.defaultView) {
          try { if (tab.document === initial) tab.close() } catch (error) {
            if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error
          }
        }
      }, nextAt ? 10000 : 0)
    },
  }
}

export function OfficialDownload({ scope, title, entries }: { scope: string; title: string; entries: Entry[] }): JSX.Element {
  const current = useRef<AbortController | null>(null)
  const [progress, setProgress] = useState('')
  const [clipboard, setClipboard] = useState('')
  const batch = entries.length > 1
  useEffect(() => () => { current.current?.abort(); current.current = null }, [])
  async function run(copy: boolean): Promise<void> {
    if (current.current) return
    const ctl = current.current = new AbortController()
    const links: string[] = []
    let target: ReturnType<typeof downloadTarget> | undefined
    setClipboard('')
    try {
      if (!copy) target = downloadTarget()
      setProgress('取消 0/' + entries.length)
      await request(scope, title, entries, ctl.signal, async url => {
        const file = resolvedFile(title, entries[links.length], url)
        if (target) await target.start(file, ctl.signal)
        links.push(url)
        setProgress('取消 ' + links.length + '/' + entries.length)
      })
      ctl.signal.throwIfAborted()
      if (copy) {
        const text = links.join('\n')
        try { await navigator.clipboard.writeText(text); toast(batch ? '已复制整季链接' : '已复制链接') }
        catch { setClipboard(text) }
      }
    } catch (e) {
      if (current.current) toast((batch ? '已处理 ' + links.length + ' 集，' : '') + (ctl.signal.aborted ? '已停止后续任务' : (e as Error).message), { err: !ctl.signal.aborted })
    } finally {
      target?.close()
      current.current = null
      setProgress('')
    }
  }
  return <>
    <button type="button" className="btn btn-primary btn-sm" onClick={() => progress ? current.current?.abort() : void run(false)}>{progress || (batch ? '下载整季' : '下载')}</button>
    <button type="button" className="btn btn-sm" disabled={!!progress} onClick={() => void run(true)}>{batch ? '复制整季' : '复制'}</button>
    {clipboard && <textarea readOnly className="field-row" aria-label="手动复制直链" value={clipboard} onFocus={e => e.target.select()} />}
  </>
}
