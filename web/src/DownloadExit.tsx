import { useLayoutEffect, useRef, useState } from 'react'

export function useDownloadExit() {
  const status = useRef({ dirty: false, busy: false })
  const [pending, setPending] = useState<(() => void) | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    if (!pending) return
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [pending])
  function request(exit: () => void): void {
    if (status.current.busy) return
    if (status.current.dirty) setPending(() => exit)
    else exit()
  }
  const confirmation = pending && <dialog ref={dialog} className="dlg" role="alertdialog" aria-label="有未保存的修改，要放弃吗？"
    style={{ position: 'fixed', margin: 'auto' }} onCancel={event => event.preventDefault()}>
    <h3 className="dlg-title">有未保存的修改，要放弃吗？</h3>
    <div className="dlg-actions">
      <button type="button" className="btn btn-primary" onClick={() => setPending(null)}>继续编辑</button>
      <button type="button" className="btn" onClick={() => { setPending(null); pending() }}>放弃修改</button>
    </div>
  </dialog>
  return { request, status, confirmation }
}

export type DownloadExit = ReturnType<typeof useDownloadExit>

export function useDownloadDraft({ status }: DownloadExit, dirty: boolean, busy: boolean): void {
  useLayoutEffect(() => {
    status.current = { dirty, busy }
    return () => { status.current = { dirty: false, busy: false } }
  }, [status, dirty, busy])
}
