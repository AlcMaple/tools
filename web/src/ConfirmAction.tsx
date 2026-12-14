import { useId, useLayoutEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'

type Choice = {
  title: string
  message: string
  confirmLabel: string
  cancelLabel?: string
  danger?: boolean
}

export function ActionDialog({ title, message, confirmLabel, cancelLabel = '取消', danger = true, onCancel, onConfirm }: Choice & {
  onCancel: () => void
  onConfirm: () => void
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const descriptionId = useId()
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    cancel.current?.focus({ preventScroll: true })
    return () => element.close()
  }, [])

  return <dialog ref={dialog} className="dlg ge-removal-dialog custom-scrollbar" role="alertdialog" aria-modal="true"
    aria-labelledby={titleId} aria-describedby={descriptionId}
    onKeyDown={e => e.stopPropagation()}
    onCancel={e => { e.preventDefault(); onCancel() }}>
    <h3 className="dlg-title" id={titleId}>{title}</h3>
    <p className="dlg-sub" id={descriptionId}>{message}</p>
    <div className="dlg-actions">
      <button ref={cancel} type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>{cancelLabel}</button>
      <button type="button" className={`btn btn-sm ${danger ? 'btn-danger' : 'btn-primary'}`} onClick={onConfirm}>{confirmLabel}</button>
    </div>
  </dialog>
}

let pending = false

// 独立挂载，避免确认按钮的点击冒泡到原来的表单、卡片或遮罩
export function ask(title: string, message: string, confirmLabel: string, danger = true, cancelLabel = '取消'): Promise<boolean> {
  if (pending) return Promise.resolve(false)
  pending = true
  const host = document.createElement('div')
  const trigger = document.activeElement
  document.body.append(host)
  const root = createRoot(host)
  return new Promise(resolve => {
    const cancel = (): void => finish(false)
    const finish = (accepted: boolean): void => {
      if (!host.isConnected) return
      window.removeEventListener('hashchange', cancel)
      window.removeEventListener('pagehide', cancel)
      root.unmount()
      host.remove()
      pending = false
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
      resolve(accepted)
    }
    window.addEventListener('hashchange', cancel)
    window.addEventListener('pagehide', cancel)
    root.render(<ActionDialog {...{ title, message, confirmLabel, danger, cancelLabel }}
      onCancel={cancel} onConfirm={() => finish(true)} />)
  })
}

export const discard = () => ask('放弃本次修改？', '尚未保存的修改将会丢失', '放弃修改', true, '继续编辑')

export const askRemoveTrack = (title: string) => ask('移出追番？',
  `《${title}》的追番记录将被删除，已有的进度、自定义标签、个人封面和神回备注也会一并移除，重新追番不会恢复这些内容`,
  '移出追番', true, '先留着')
