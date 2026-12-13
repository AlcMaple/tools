import { useEffect, useRef, useState } from 'react'
import { namedFile } from '../shared/named-download'
import manifest from '../episode-helper/manifest.json'
import { toast } from './Toast'

interface Entry { episode: number; url: string; page: boolean; quality?: string }
interface Result { version?: string; original?: string; sent?: boolean; url?: string; error?: string }
interface Port {
  postMessage: (data: object) => void
  disconnect: () => void
  onMessage: { addListener: (fn: (data: Result) => void) => void }
  onDisconnect: { addListener: (fn: () => void) => void }
}
type Browser = { chrome?: { runtime?: { connect: (id: string) => Port; lastError?: unknown } } }

const extensionId = 'pekfpndmbjdgedhdlekedlfjilmgjake'

export function ExtensionInstall(): JSX.Element {
  const [installed, setInstalled] = useState('')
  useEffect(() => {
    const runtime = (window as Browser).chrome?.runtime
    if (!runtime?.connect) return
    const port = runtime.connect(extensionId)
    const timer = setTimeout(() => port.disconnect(), 5000)
    port.onDisconnect.addListener(() => { void runtime.lastError; clearTimeout(timer) })
    port.onMessage.addListener(data => {
      // 1.3.0 和 1.3.1 没有版本接口，会把查询当作无效任务
      if (data.version) setInstalled(data.version)
      else if (data.error === '无效的分集任务') setInstalled('旧版')
      port.disconnect()
    })
    port.postMessage({ checkVersion: true })
    return () => { clearTimeout(timer); port.disconnect() }
  }, [])
  const update = installed && (installed === '旧版' ||
    installed.localeCompare(manifest.version, 'en', { numeric: true }) < 0)
  return <details className="small">
    <summary className="download-text">{update ? '分集下载扩展有新版 ' + manifest.version : installed ? '分集下载扩展 ' + installed : '安装分集下载扩展'}</summary>
    <p><a className="btn btn-sm" href={'/episode-helper.zip?v=' + manifest.version} download>下载扩展 ZIP · {manifest.version}</a></p>
    <p>更新：解压并覆盖原扩展文件夹里的文件，在扩展管理页点「重新加载」，再刷新本站，无需移除扩展</p>
    <p>首次安装：解压并保留文件夹，打开 <code>chrome://extensions</code> 或 <code>edge://extensions</code>，开启开发者模式，选择「加载已解压的扩展程序」，选中含 manifest.json 的文件夹，刷新本站</p>
  </details>
}

function request(scope: string, title: string, entries: Entry[], signal: AbortSignal,
  copy: boolean, onEntry: (url: string, original?: string) => void): Promise<void> {
  const runtime = (window as Browser).chrome?.runtime
  const missing = '请安装或更新分集下载扩展，然后刷新本页'
  if (!runtime?.connect) throw new Error(missing)
  const items = entries.map(entry => ({
    id: entry.page ? new URL(entry.url).searchParams.get('v') : undefined,
    direct: entry.page ? undefined : entry.url,
    name: namedFile(title, entry.episode, entry.url, entry.quality).name,
  }))
  return new Promise((resolve, reject) => {
    const port = runtime.connect(extensionId)
    let done = false, count = 0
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
      if (copy ? !data.url : data.sent !== true) return finish(missing)
      onEntry(data.url || '', data.original)
      if (++count === items.length) finish()
    })
    try { port.postMessage({ scope, entries: items, copy: true, dispatch: !copy }) } catch { finish(missing) }
  })
}

export function OfficialDownload({ scope, title, entries, onOriginal }: { onOriginal?: (url: string, name: string) => void; scope: string; title: string; entries: Entry[] }): JSX.Element {
  const current = useRef<AbortController | null>(null)
  const [progress, setProgress] = useState('')
  const [clipboard, setClipboard] = useState('')
  const batch = entries.length > 1
  useEffect(() => () => { current.current?.abort(); current.current = null }, [])
  async function run(copy: boolean): Promise<void> {
    if (current.current) return
    const ctl = current.current = new AbortController()
    const links: string[] = []
    let processed = 0
    setClipboard('')
    try {
      setProgress('取消 0/' + entries.length)
      await request(scope, title, entries, ctl.signal, copy, (url, original) => {
        const entry = entries[processed]
        if (entry.page) {
          const name = copy ? new URL(url).pathname.split('/').pop() : original
          if (name && /^\d+(-sc|-tc)?-\d{3,4}p\.mp4$/i.test(name)) onOriginal?.(entry.url, name)
        }
        if (copy) links.push(url)
        setProgress('取消 ' + ++processed + '/' + entries.length)
      })
      ctl.signal.throwIfAborted()
      if (copy) {
        const text = links.join('\n')
        try { await navigator.clipboard.writeText(text); toast(batch ? '已复制整季链接' : '已复制链接') }
        catch { setClipboard(text) }
      }
    } catch (e) {
      if (current.current) toast((batch ? '已处理 ' + processed + ' 集，' : '') + (ctl.signal.aborted ? '已停止后续任务' : (e as Error).message), { err: !ctl.signal.aborted })
    } finally {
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
