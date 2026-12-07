export interface AdminChange {
  id: number
  admin: boolean
}

export interface AdminAccount extends AdminChange {
  username: string
  configured: boolean
}
