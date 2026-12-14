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
