import { ActionDialog } from './ConfirmAction'
import { useLayoutEffect, useRef, useState } from 'react'

export function useDownloadExit() {
  const status = useRef({ dirty: false, busy: false })
  const [pending, setPending] = useState<(() => void) | null>(null)
  function request(exit: () => void): void {
    if (status.current.busy) return
    if (status.current.dirty) setPending(() => exit)
    else exit()
  }
  const confirmation = pending && <ActionDialog title="放弃本次修改？" message="尚未保存的下载链接修改将会丢失"
    cancelLabel="继续编辑" confirmLabel="放弃修改" onCancel={() => setPending(null)}
    onConfirm={() => { setPending(null); pending() }} />
  return { request, status, confirmation }
}

export type DownloadExit = ReturnType<typeof useDownloadExit>

export function useDownloadDraft({ status }: DownloadExit, dirty: boolean, busy: boolean): void {
  useLayoutEffect(() => {
    status.current = { dirty, busy }
    return () => { status.current = { dirty: false, busy: false } }
  }, [status, dirty, busy])
}
