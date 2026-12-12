import { randomUUID } from 'node:crypto'
import { linkSync, renameSync, rmSync } from 'node:fs'
import { db } from './db'

// 封面和下载配置在磁盘，操作日志在库里。改名失败要撤销日志；数据库提交失败则还原旧文件
export function commitCatalogFile(path: string, staged: string | null, update: () => boolean): void {
  const backup = path + '.' + randomUUID() + '.bak'
  let hadFile = false, replaced = false, keepBackup = false
  try {
    db.transaction(() => {
      if (!update()) return
      try { linkSync(path, backup); hadFile = true }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (staged !== null) renameSync(staged, path)
      else if (hadFile) rmSync(path)
      replaced = true
    }).immediate()
  } catch (error) {
    if (replaced) {
      keepBackup = hadFile
      if (hadFile) renameSync(backup, path)
      else rmSync(path, { force: true })
      keepBackup = false
    }
    throw error
  } finally {
    if (hadFile && !keepBackup) {
      try { rmSync(backup, { force: true }) } catch (error) { console.warn('[catalog] 旧文件清理失败', error) }
    }
  }
}
