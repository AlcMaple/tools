import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { ipcErrMsg } from '../pages/homework/shared'
import { desktopLibraryStore } from '../stores/desktopLibraryStore'

const input = 'w-full rounded-lg border border-outline-variant/30 bg-surface-container px-3 py-2.5 text-sm text-on-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary'
const button = 'min-h-11 rounded-lg px-4 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary active:opacity-70 disabled:opacity-50'

export function DesktopAccountLoginDialog({ username: savedName, expired, origin, development, onClose }: {
  username?: string
  expired: boolean
  origin?: string
  development: boolean
  onClose: () => void
}): JSX.Element {
  const [username, setUsername] = useState(savedName ?? '')
  const [password, setPassword] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descriptionId = useId()
  const errorId = useId()

  useEffect(() => {
    const element = dialog.current
    if (!element) return
    const previousFocus = document.activeElement
    element.showModal()
    element.querySelector<HTMLInputElement>(savedName ? 'input[type="password"]' : 'input[autocomplete="username"]')?.focus()
    return () => {
      element.close()
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus()
    }
  }, [savedName])

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (pending || !username.trim() || !password) return
    setPending(true)
    setError('')
    try {
      await desktopLibraryStore.login({ username: username.trim(), password, origin })
      onClose()
    } catch (failure) {
      setError(ipcErrMsg(failure, '登录失败'))
    } finally {
      setPending(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      className="m-auto max-h-[90vh] w-[420px] max-w-[calc(100%-2rem)] overflow-y-auto rounded-xl border border-outline-variant/30 bg-surface-container-high text-on-surface shadow-2xl backdrop:bg-black/60 custom-scrollbar"
      onCancel={event => { event.preventDefault(); if (!pending) onClose() }}
    >
      <form onSubmit={event => void submit(event)} className="space-y-4 p-5 sm:p-6">
        <div className="space-y-1.5">
          <h2 id={titleId} className="text-xl font-bold">{expired ? '重新登录' : '登录'}{development ? '开发环境' : '番外小站'}</h2>
          <p id={descriptionId} className="text-sm leading-relaxed text-on-surface-variant">
            {expired ? '重新登录后继续同步改动' : '使用网页版账号，自动同步追番、锦囊妙计和妙语库'}
          </p>
        </div>
        <label className="block space-y-1.5 text-sm">
          <span>用户名或邮箱</span>
          <input className={input} autoComplete="username" value={username} disabled={pending} required
            onChange={event => setUsername(event.target.value)} />
        </label>
        <label className="block space-y-1.5 text-sm">
          <span>密码</span>
          <input className={input} type="password" autoComplete="current-password" value={password} disabled={pending} required
            aria-describedby={error ? errorId : undefined} onChange={event => setPassword(event.target.value)} />
        </label>
        <div className="relative pb-7">
          {error && <p id={errorId} role="alert" className="absolute inset-x-0 bottom-0 line-clamp-2 min-h-5 text-xs leading-tight text-error">{error}</p>}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={button + ' border border-outline-variant/30'} disabled={pending} onClick={onClose}>
            {expired ? '稍后登录' : '先在本机使用'}
          </button>
          <button type="submit" className={button + ' bg-primary text-on-primary'} disabled={pending || !username.trim() || !password}>
            {pending ? '登录中…' : '登录'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
