// 生成零外部依赖的单文件离线维护页（供 Nginx 停机 / 重建 / 503 静态返回使用）。
// 与 server/maintenance.ts 共享同一份模板，挂在 vite build 之后输出到 dist/maintenance.html，
// 也可通过命令行参数指定任意目标路径（如 /opt/mapletools-data/maintenance.html）。
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildOfflineMaintenancePage } from '../server/maintenance-page'

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const targetArg = process.argv[2]?.trim()
const outPath = targetArg ? resolve(targetArg) : join(webRoot, 'dist/maintenance.html')

const html = buildOfflineMaintenancePage()
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, html, 'utf8')
console.log(`[maintenance-page] ${outPath}  ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`)
