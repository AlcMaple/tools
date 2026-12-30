export const ADMIN_ACTIONS = {
  'cover.inspect': '查看个人封面',
  'cover.resolve': '处理封面',
  'cover.upload': '上传封面',
  'cover.update': '更新封面',
  'cover.remove': '移除封面',
  'anime.edit': '编辑番剧资料',
  'genre.show': '在常用题材中显示标签',
  'genre.hide': '在常用题材中隐藏标签',
  'watch.set': '设置在线观看链接',
  'watch.clear': '清空在线观看链接',
  'download.set': '设置下载链接',
  'download.clear': '清空下载链接',
  'download.episodes': '设置逐集下载',
  'admin.grant': '授予管理员权限',
  'admin.revoke': '移除管理员权限',
  'restricted.grant': '授予受限番剧权限',
  'restricted.revoke': '移除受限番剧权限',
  'login.unlock': '解除登录限制',
  'reset.issue': '签发账号重置链接',
  'feedback.reply': '回复反馈',
  'feedback.status': '处理反馈状态',
  'feedback.retry': '重新发送反馈提醒邮件',
} as const

export type AdminAction = keyof typeof ADMIN_ACTIONS

export interface AdminAuditEntry {
  id: number
  at: number
  action: AdminAction
  actorId: number
  actorName: string
  targetId: string
  targetName: string
  detail: string
}

export interface AdminAuditPage {
  items: AdminAuditEntry[]
  next: number | null
}
