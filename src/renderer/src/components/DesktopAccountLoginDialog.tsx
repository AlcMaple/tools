import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { ipcErrMsg } from '../pages/homework/shared'
import { desktopLibraryStore } from '../stores/desktopLibraryStore'

const focusRing = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary'
const input = `min-h-11 w-full rounded-xl border border-outline-variant/35 bg-surface-container-low px-3.5 py-2.5 text-sm text-on-surface ${focusRing}`
const modeButton = `min-h-10 rounded-lg border border-transparent px-3 text-sm font-semibold text-on-surface-variant ${focusRing} aria-pressed:border-outline-variant/30 aria-pressed:bg-surface-container-highest aria-pressed:text-on-surface active:opacity-70 disabled:opacity-50`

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

  const switchForm = (register: boolean): void => {
    if (registering === register) return
    setRegistering(register)
    if (savedName) setUsername(register ? '' : savedName)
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
      className="custom-scrollbar m-auto max-h-[calc(100dvh-2rem)] w-[440px] max-w-[calc(100%-2rem)] overflow-y-auto rounded-2xl border border-outline-variant/30 bg-surface-container-high text-on-surface shadow-2xl backdrop:bg-black/55"
      onCancel={event => { event.preventDefault(); if (!pending) onClose() }}
    >
      <div className="p-5 sm:p-7">
        <header className="relative mb-5 pr-12">
          <h2 id={titleId} className="text-2xl font-bold leading-tight">
            {registering ? '注册番外小站账号' : `${expired ? '重新登录' : '登录'}${development ? '开发环境' : '番外小站'}`}
          </h2>
          <p id={descriptionId} className="mt-2 text-sm leading-relaxed text-on-surface-variant">
            {expired && !registering ? '登录后继续同步改动' : '同步追番、锦囊妙计和妙语库'}
          </p>
          <button type="button" aria-label="关闭" disabled={pending} onClick={onClose}
            className={`absolute right-0 top-0 grid size-10 place-items-center rounded-full border border-outline-variant/30 text-on-surface-variant ${focusRing} active:opacity-70 disabled:opacity-50`}>
            <span aria-hidden="true" className="material-symbols-outlined text-[20px] leading-none">close</span>
          </button>
        </header>
        <div role="group" aria-label="账号操作" className="mb-5 grid grid-cols-2 gap-1 rounded-xl bg-surface-container-low p-1">
          <button type="button" className={modeButton} aria-pressed={!registering} disabled={pending} onClick={() => switchForm(false)}>登录</button>
          <button type="button" className={modeButton} aria-pressed={registering} disabled={pending} onClick={() => switchForm(true)}>注册</button>
        </div>
        <form onSubmit={event => void submit(event)}>
          <div className="grid gap-3.5">
            <label className="grid gap-1.5 text-sm">
              <span>{registering ? '用户名' : '用户名或邮箱'}</span>
              <input ref={usernameField} className={input} autoComplete="username" value={username} disabled={pending} required
                onChange={event => setUsername(event.target.value)} />
            </label>
            <label className="grid gap-1.5 text-sm">
              <span>密码</span>
              <input className={input} type="password" autoComplete={registering ? 'new-password' : 'current-password'} value={password}
                disabled={pending} required aria-describedby={error && !registering ? errorId : undefined} onChange={event => setPassword(event.target.value)} />
            </label>
            {registering && (
              <label className="grid gap-1.5 text-sm">
                <span>确认密码</span>
                <input className={input} type="password" autoComplete="new-password" value={confirm} disabled={pending} required
                  aria-describedby={error ? errorId : undefined} onChange={event => setConfirm(event.target.value)} />
              </label>
            )}
          </div>
          <div className="relative pt-9">
            {error && <p id={errorId} role="alert" className="absolute inset-x-0 top-1 line-clamp-2 break-words text-xs leading-4 text-error">{error}</p>}
            <button type="submit" disabled={!canSubmit}
              className={`min-h-11 w-full rounded-xl bg-primary px-4 text-sm font-semibold text-on-primary ${focusRing} active:opacity-70 disabled:opacity-50`}>
              {pending ? `${action}中…` : action}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  )
}
