import { useEffect, useState } from 'react'
import type { AdminAccount } from '../shared/admin'
import { auth } from './auth'
import { toast } from './Toast'

export function AdminSettings({ owner }: { owner: number }): JSX.Element {
  const [users, setUsers] = useState<AdminAccount[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [query, setQuery] = useState('')
  const [changes, setChanges] = useState(new Map<number, boolean>())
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
    setChanges(current => {
      const next = new Map(current)
      if (user.admin === checked) next.delete(user.id)
      else next.set(user.id, checked)
      return next
    })
  }

  async function save(): Promise<void> {
    setSaving(true)
    try {
      const result = await auth.saveAdminAccounts(owner, Array.from(changes, ([id, admin]) => ({ id, admin })))
      setUsers(result.users)
      setChanges(new Map())
      toast('管理员权限已保存')
    } catch (error) {
      toast(error instanceof Error ? error.message : '管理员权限保存失败', { err: true })
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <p className="small muted" role="status">正在读取用户列表…</p>
  if (loadError) return <div className="row mt12">
    <span role="alert" className="small">{loadError}</span>
    <button className="btn btn-sm" type="button" onClick={() => setAttempt(attempt + 1)}>重新读取</button>
  </div>

  const search = query.trim().toLowerCase()
  const matches = users.filter(user => user.username.toLowerCase().includes(search) || String(user.id) === search)
  return <div className="admin-settings">
    <p className="small muted">勾选的用户可管理全站内容、重置账号和设置其他管理员</p>
    <div className="field-row">
      <input type="search" aria-label="搜索用户名或用户 ID" placeholder="搜索用户名或用户 ID" value={query} onChange={e => setQuery(e.target.value)} />
    </div>
    <div className="admin-settings-list" role="group" aria-label="管理员名单">
      {matches.map(user => <label className="admin-settings-user" key={user.id}>
        <input type="checkbox" checked={changes.get(user.id) ?? user.admin} disabled={saving || user.configured || user.id === owner}
          onChange={e => changeRole(user, e.target.checked)} />
        <span>{user.username} <small className="faint">#{user.id}</small></span>
        <small className="muted">{[user.id === owner && '我', user.configured && '固定管理员'].filter(Boolean).join(' · ')}</small>
      </label>)}
      {!matches.length && <p className="small muted">没有匹配的用户</p>}
    </div>
    <button type="button" className="btn btn-sm btn-primary" disabled={saving || !changes.size} onClick={() => void save()}>
      {saving ? '保存中…' : '保存权限'}
    </button>
  </div>
}
