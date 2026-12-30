import { CoverManager } from './CoverManager'
import { OperationsCenter } from './OperationsCenter'
import { BgmReviews } from './BgmReviews'
import { ask } from './ConfirmAction'
import { useEffect, useState } from 'react'
import type { AdminAccount, AdminChange, LoginLimit } from '../shared/admin'
import { AdminAuditLog } from './AdminAuditLog'
import { auth } from './auth'
import { toast } from './Toast'

export function AdminSettings({ owner, onCount }: { owner: number; onCount: (n: number) => void }): JSX.Element {
  const [users, setUsers] = useState<AdminAccount[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [query, setQuery] = useState('')
  const [role, setRole] = useState<'admin' | 'restrictedCatalog' | 'logs' | 'covers' | 'operations' | 'limits' | 'bgm'>('admin')
  const [changes, setChanges] = useState(new Map<number, AdminChange>())
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    setLoading(true)
    setLoadError('')
    void auth.adminAccounts().then(({ users }) => {
      if (active) setUsers(users)
    }).catch(error => {
      if (active) setLoadError(error instanceof Error ? error.message : '读取用户列表失败')
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [attempt])

  function changeRole(user: AdminAccount, checked: boolean): void {
    if (role === 'covers' || role === 'operations' || role === 'limits' || role === 'logs' || role === 'bgm') return
    setChanges(current => {
      const next = new Map(current)
      const change = { ...next.get(user.id), id: user.id, [role]: user[role] === checked ? undefined : checked }
      if (change.admin === undefined && change.restrictedCatalog === undefined) next.delete(user.id)
      else next.set(user.id, change)
      return next
    })
  }

  async function save(): Promise<void> {
    const summary = [...changes.values()].map(change => {
      const name = users.find(user => user.id === change.id)?.username ?? '#' + change.id
      const roles = [
        change.admin !== undefined && (change.admin ? '设为管理员' : '取消管理员'),
        change.restrictedCatalog !== undefined && (change.restrictedCatalog ? '授予受限番剧查看权' : '取消受限番剧单独授权'),
      ]
      return name + '：' + roles.filter(Boolean).join('、')
    })
    if (saving || !changes.size || !await ask(`修改 ${changes.size} 个账号的权限？`, summary.join('\n'), '保存权限', false)) return
    setSaving(true)
    try {
      const result = await auth.saveAdminAccounts(owner, [...changes.values()])
      setUsers(result.users)
      setChanges(new Map())
      toast('权限已保存')
    } catch (error) {
      toast(error instanceof Error ? error.message : '权限保存失败', { err: true })
    } finally {
      setSaving(false)
    }
  }

  const search = query.trim().toLowerCase()
  const matches = users.filter(user => user.username.toLowerCase().includes(search) || String(user.id) === search)
  const editingAdmins = role === 'admin'
  return <div className="admin-settings">
    <div className="row">
      <div className="seg admin-tabs" role="group" aria-label="站点管理">
        <button type="button" className={editingAdmins ? 'on' : ''} aria-pressed={editingAdmins} onClick={() => setRole('admin')}>管理权限</button>
        <button type="button" className={role === 'restrictedCatalog' ? 'on' : ''} aria-pressed={role === 'restrictedCatalog'} onClick={() => setRole('restrictedCatalog')}>受限番剧</button>
        <button type="button" className={role === 'operations' ? 'on' : ''} aria-pressed={role === 'operations'} onClick={() => setRole('operations')}>后台任务</button>
        <button type="button" className={role === 'covers' ? 'on' : ''} aria-pressed={role === 'covers'} onClick={() => setRole('covers')}>封面管理</button>
        <button type="button" className={role === 'logs' ? 'on' : ''} aria-pressed={role === 'logs'} onClick={() => setRole('logs')}>操作日志</button>
        <button type="button" className={role === 'bgm' ? 'on' : ''} aria-pressed={role === 'bgm'} onClick={() => setRole('bgm')}>BGM</button>
        <button type="button" className={role === 'limits' ? 'on' : ''} aria-pressed={role === 'limits'} onClick={() => setRole('limits')}>登录限制</button>
      </div>
    </div>
    {role === 'covers' ? <CoverManager key={owner} owner={owner} /> : role === 'operations' ? <OperationsCenter key={owner} owner={owner} /> : role === 'limits' ? <LoginLimits owner={owner} /> : role === 'bgm' ? <BgmReviews owner={owner} onCount={onCount} /> : role === 'logs' ? <AdminAuditLog /> : loading ? <p className="small muted" role="status">正在读取用户列表…</p>
      : loadError ? <div className="row mt12">
        <span role="alert" className="small">{loadError}</span>
        <button className="btn btn-sm" type="button" onClick={() => setAttempt(attempt + 1)}>重新读取</button>
      </div> : <>
        <p className="small muted">{editingAdmins ? '勾选的用户可管理全站内容、重置账号和设置其他管理员' : '勾选的用户可查看受限番剧，管理员已拥有查看权限'}</p>
        <div className="field-row">
          <input type="search" aria-label="搜索用户名或用户 ID" placeholder="搜索用户名或用户 ID" value={query} onChange={e => setQuery(e.target.value)} />
        </div>
        <div className="admin-settings-list" role="group" aria-label={editingAdmins ? '管理员名单' : '受限番剧授权名单'}>
          {matches.map(user => {
            const pending = changes.get(user.id)
            const admin = pending?.admin ?? user.admin
            const checked = editingAdmins ? admin : admin || (pending?.restrictedCatalog ?? user.restrictedCatalog)
            return <label className="admin-settings-user" key={user.id}>
              <input type="checkbox" checked={checked} disabled={saving || (editingAdmins ? user.configured || user.id === owner : admin)}
                onChange={e => changeRole(user, e.target.checked)} />
              <span>{user.username} <small className="faint">#{user.id}</small></span>
              <small className="muted">{[user.id === owner && '我', user.configured ? '超级管理员' : !editingAdmins && admin && '管理员'].filter(Boolean).join(' · ')}</small>
            </label>
          })}
          {!matches.length && <p className="small muted">没有匹配的用户</p>}
        </div>
        <button type="button" className="btn btn-sm btn-primary" disabled={saving || !changes.size} onClick={() => void save()}>
          {saving ? '保存中…' : '保存权限'}
        </button>
    </>}
  </div>
}

function LoginLimits({ owner }: { owner: number }) {
  const [limits, setLimits] = useState<LoginLimit[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')

  async function refresh() {
    setBusy(true)
    setError('')
    try {
      setLimits(await auth.loginLimits())
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取登录限制失败')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void refresh() }, [])
  useEffect(() => {
    if (!limits.length) return
    const timer = window.setTimeout(() => {
      setLimits(rows => rows.filter(row => row.resetAt > Date.now()))
    }, Math.min(...limits.map(row => row.resetAt)) - Date.now() + 1)
    return () => window.clearTimeout(timer)
  }, [limits])

  async function unlock(row: LoginLimit) {
    const note = row.kind === 'IP' ? '共用此 IP 的所有人都能重新尝试，登录名限制仍然有效' : '仅解除这个登录名的限制，IP 限制仍然有效'
    if (!await ask('解除' + row.kind + '限制？', row.name + '\n' + note, '解除限制', false)) return
    setBusy(true)
    try {
      await auth.unlockLogin(owner, row.id)
      setLimits(rows => rows.filter(item => item.id !== row.id))
      toast('已解除登录限制')
    } catch (e) {
      toast(e instanceof Error ? e.message : '解除登录限制失败', { err: true })
    } finally {
      setBusy(false)
    }
  }

  return <>
    <div className="row">
      <button type="button" className="btn btn-sm" disabled={busy} onClick={refresh}>刷新</button>
      <span className="small muted" role="status">{error || (busy ? '处理中…' : !limits.length ? '当前没有登录限制' : '')}</span>
    </div>
    {!error && <div className="admin-settings-list">
      {limits.map(row => <div key={row.id} className="admin-settings-user" style={{ cursor: 'default' }}>
        <span>{row.kind}：<bdi>{row.name || '（空）'}</bdi><br />
          <small className="muted">{new Date(row.resetAt).toLocaleTimeString()} 自动解除</small>
        </span>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => unlock(row)}>解除限制</button>
      </div>)}
    </div>}
  </>
}
