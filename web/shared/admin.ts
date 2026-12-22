export interface LoginLimit {
  id: string
  kind: 'IP' | '登录名'
  name: string
  resetAt: number
}

export interface AdminChange {
  id: number
  admin?: boolean
  restrictedCatalog?: boolean
}

export interface AdminAccount {
  id: number
  admin: boolean
  restrictedCatalog: boolean
  username: string
  configured: boolean
}
