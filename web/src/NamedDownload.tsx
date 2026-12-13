import { useEffect, useRef, useState } from 'react'
import { toast } from './Toast'
import { ariaList, type NamedFile } from '../shared/named-download'

type Picker = { showDirectoryPicker?: (opts: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle> }

function exportList(files: NamedFile[]): void {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([ariaList(files)], { type: 'text/plain;charset=utf-8' }))
  a.download = files.length === 1 ? files[0].name + '.txt' : '整季下载.txt'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
}

export function NamedDownload({ files }: { files: NamedFile[] }): JSX.Element {
  const [count, setCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const task = useRef<AbortController | null>(null)
  useEffect(() => () => { task.current?.abort(); task.current = null }, [])
  const batch = files.length > 1
  async function save(): Promise<void> {
    if (task.current) return
    const ctl = task.current = new AbortController()
    setBusy(true)
    setCount(0)
    let done = 0
    try {
      const dir = await (window as Picker).showDirectoryPicker!({ mode: 'readwrite' })
      for (const { name, url } of files) {
        ctl.signal.throwIfAborted()
        setCount(done)
        try {
          await dir.getFileHandle(name)
          throw new Error(name + ' 已存在，请选择空文件夹')
        } catch (e) {
          if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e
        }
        const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(7200000)])
        const res = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
        if (res.status !== 200 || !res.body || /text\/|json|xml/i.test(res.headers.get('content-type') ?? '') || res.headers.get('content-length') === '0') {
          await res.body?.cancel()
          throw new Error('未取得完整文件（HTTP ' + res.status + '）')
        }
        signal.throwIfAborted()
        const handle = await dir.getFileHandle(name, { create: true })
        try {
          await res.body.pipeTo(await handle.createWritable(), { signal })
        } catch (err) {
          if ((await handle.getFile()).size === 0) await dir.removeEntry(name)
          throw err
        }
        done++
      }
      toast('已保存 ' + done + ' 集')
    } catch (e) {
      const reason = ctl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError') ? '已取消'
        : e instanceof TypeError ? '直存失败，请检查网络或使用 aria2 清单' : String(e)
      if (task.current) toast('已保存 ' + done + '/' + files.length + ' · ' + reason, { err: reason !== '已取消' })
    } finally {
      ctl.abort()
      task.current = null
      setBusy(false)
    }
  }
  return <>
    {(window as Picker).showDirectoryPicker && <button type="button" className="btn btn-primary btn-sm" onClick={() => busy ? task.current?.abort() : void save()}>{busy ? batch ? '取消 ' + count + '/' + files.length : '取消下载' : batch ? '下载整季' : '按集命名下载'}</button>}
    <button type="button" className="btn btn-sm" onClick={() => exportList(files)}>导出 aria2 清单</button>
    {batch && <button type="button" className="btn btn-sm" disabled={busy} onClick={async () => {
      try { await navigator.clipboard.writeText(files.map(f => f.url).join('\n')); toast('已复制整季直链') }
      catch { toast('剪贴板不可用，请导出清单') }
    }}>复制整季直链</button>}
  </>
}
