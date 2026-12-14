import { db } from './db'
import { recordAdminAction } from './admin-audit'
import type { AdminAccount, AdminChange } from '../shared/admin'

const verifiedEmail = "lower(email) = ? AND email_verified_at IS NOT NULL AND email_verified_at <> ''"
const verifiedEmailAdmins = db.prepare<[string], { id: number }>(`SELECT id FROM users WHERE ${verifiedEmail}`)
const adminAccount = db.prepare<[number, string | null]>(
  `SELECT 1 FROM users WHERE id = ? AND (admin_granted = 1 OR (${verifiedEmail}))`,
)
const accounts = db.prepare<[], { id: number; username: string; admin_granted: number; restricted_catalog_granted: number }>(
  'SELECT id, username, admin_granted, restricted_catalog_granted FROM users ORDER BY username, id',
)
const setGrant = db.prepare('UPDATE users SET admin_granted = ?, tracks_view_rev = tracks_view_rev + 1 WHERE id = ?')
const setCatalogGrant = db.prepare('UPDATE users SET restricted_catalog_granted = ?, tracks_view_rev = tracks_view_rev + 1 WHERE id = ?')
const hasCatalogGrant = db.prepare<[number]>('SELECT 1 FROM users WHERE id = ? AND restricted_catalog_granted = 1')

const configuredEmail = () => process.env.FEEDBACK_ADMIN_EMAIL?.trim().toLowerCase() || null
// 只在本地开发账号初始化后生效，避免把测试权限写进可迁移的数据库
let localAdminId: number | undefined

export function setLocalDevelopmentAdmin(id: number) {
  localAdminId = id
}

function configuredIds() {
  const ids = new Set((process.env.FEEDBACK_ADMIN_USER_IDS ?? '').split(',').map(v => Number(v.trim())).filter(v => Number.isSafeInteger(v) && v > 0))
  if (localAdminId !== undefined && process.env.NODE_ENV === 'development' && !process.env.VERCEL) ids.add(localAdminId)
  return ids
}

export function configuredAdminIds(): Set<number> {
  const ids = configuredIds()
  const email = configuredEmail()
  if (email) for (const { id } of verifiedEmailAdmins.all(email)) ids.add(id)
  return ids
}

export function isAdminUid(uid: number): boolean {
  return configuredIds().has(uid) || !!adminAccount.get(uid, configuredEmail())
}

export function canSeeRestrictedCatalog(uid: number | undefined): boolean {
  return uid !== undefined && (isAdminUid(uid) || !!hasCatalogGrant.get(uid))
}

export function listAdminAccounts(): AdminAccount[] {
  const configuredIds = configuredAdminIds()
  return accounts.all().map(({ id, username, admin_granted, restricted_catalog_granted }) => {
    const configured = configuredIds.has(id)
    return { id, username, admin: configured || admin_granted === 1, restrictedCatalog: restricted_catalog_granted === 1, configured }
  }).sort((a, b) => Number(b.admin) - Number(a.admin))
}

export const updateAdminAccounts = db.transaction((actor: number, changes: AdminChange[]) => {
  if (!isAdminUid(actor)) return { status: 403, error: '需要管理员权限' } as const
  const users = listAdminAccounts()
  const byId = new Map(users.map(user => [user.id, user]))
  for (const { id, admin } of changes) {
    const user = byId.get(id)
    if (!user) return { status: 404, error: '选中的用户已不存在，请重新打开管理员设置' } as const
    if (admin !== undefined && id === actor) return { status: 409, error: '不能修改自己的管理员权限' } as const
    if (admin !== undefined && user.configured) return { status: 409, error: '固定管理员的权限由服务器配置' } as const
  }
  // 只写勾选发生变化的账号，同时编辑其他用户的管理员不会互相覆盖
  for (const { id, admin, restrictedCatalog } of changes) {
    const user = byId.get(id)!
    if (restrictedCatalog !== undefined && user.restrictedCatalog !== restrictedCatalog) {
      setCatalogGrant.run(Number(restrictedCatalog), id)
      recordAdminAction(actor, restrictedCatalog ? 'restricted.grant' : 'restricted.revoke', id, user.username)
    }
    if (admin === undefined || user.admin === admin) continue
    setGrant.run(Number(admin), id)
    recordAdminAction(actor, admin ? 'admin.grant' : 'admin.revoke', id, user.username)
    // 授权前给目标签的旧链接、撤权者此前签的链接都不能成为找回管理员权限的入口
    if (admin) db.prepare('DELETE FROM password_reset WHERE user_id = ? AND used_at IS NULL').run(id)
    else db.prepare('DELETE FROM password_reset WHERE issued_by = ? AND used_at IS NULL').run(id)
  }
  return { users: listAdminAccounts() }
})
