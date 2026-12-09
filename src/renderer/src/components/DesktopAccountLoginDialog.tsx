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
  const [confirm, setConfirm] = useState('')
  const [registering, setRegistering] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const usernameField = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const descriptionId = useId()
  const errorId = useId()
  const action = registering ? '注册' : '登录'
  const canSubmit = !pending && !!username.trim() && !!password && (!registering || !!confirm)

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

  const switchForm = (): void => {
    setRegistering(!registering)
    setUsername(registering ? savedName ?? '' : '')
    setPassword('')
    setConfirm('')
    setError('')
    usernameField.current?.focus()
  }

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!canSubmit) return
    setPending(true)
    setError('')
    try {
      const credentials = { username: username.trim(), password, origin }
      if (registering) await desktopLibraryStore.register({ ...credentials, confirm })
      else await desktopLibraryStore.login(credentials)
      onClose()
    } catch (failure) {
      setError(ipcErrMsg(failure, `${action}失败`))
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
          <h2 id={titleId} className="text-xl font-bold">
            {registering ? '注册番外小站账号' : `${expired ? '重新登录' : '登录'}${development ? '开发环境' : '番外小站'}`}
          </h2>
          <p id={descriptionId} className="text-sm leading-relaxed text-on-surface-variant">
            {registering ? '注册后自动登录' : expired ? '重新登录后继续同步改动' : '使用网页版账号，自动同步追番、锦囊妙计和妙语库'}
          </p>
        </div>
        <label className="block space-y-1.5 text-sm">
          <span>{registering ? '用户名' : '用户名或邮箱'}</span>
          <input ref={usernameField} className={input} autoComplete="username" value={username} disabled={pending} required
            onChange={event => setUsername(event.target.value)} />
        </label>
        <label className="block space-y-1.5 text-sm">
          <span>密码</span>
          <input className={input} type="password" autoComplete={registering ? 'new-password' : 'current-password'} value={password}
            disabled={pending} required aria-describedby={error && !registering ? errorId : undefined} onChange={event => setPassword(event.target.value)} />
        </label>
        {registering && (
          <label className="block space-y-1.5 text-sm">
            <span>确认密码</span>
            <input className={input} type="password" autoComplete="new-password" value={confirm} disabled={pending} required
              aria-describedby={error ? errorId : undefined} onChange={event => setConfirm(event.target.value)} />
          </label>
        )}
        <div className="relative pb-7">
          {error && <p id={errorId} role="alert" className="absolute inset-x-0 bottom-0 line-clamp-2 min-h-5 text-xs leading-tight text-error">{error}</p>}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button type="button" className={button + ' text-primary'} disabled={pending} onClick={switchForm}>
            {registering ? '返回登录' : '注册账号'}
          </button>
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <button type="button" className={button + ' border border-outline-variant/30'} disabled={pending} onClick={onClose}>
              {expired ? '稍后登录' : '先在本机使用'}
            </button>
            <button type="submit" className={button + ' bg-primary text-on-primary'} disabled={!canSubmit}>
              {pending ? `${action}中…` : action}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  )
}
