import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const webRoot = fileURLToPath(new URL('../web/', import.meta.url))
const npmCli = process.env.npm_execpath
const windows = process.platform === 'win32'
if (!npmCli) throw new Error('请用 npm run dev:test 启动桌面测试环境')

const npm = (args, options = {}) => spawn(process.execPath, [npmCli, ...args], {
  cwd: root, stdio: 'inherit', ...options,
})

const [built] = await once(npm(['run', 'build:agent-release', '--workspace', 'web']), 'exit')
if (built !== 0) process.exit(built ?? 1)

process.env.NODE_ENV = 'development'
process.chdir(webRoot)
const { createServer } = await import('vite')
const server = await createServer()
let desktop
const stopDesktop = () => {
  if (!desktop?.pid || desktop.exitCode !== null || desktop.signalCode !== null) return
  if (windows) {
    spawnSync('taskkill.exe', ['/pid', String(desktop.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
  } else {
    try { process.kill(-desktop.pid, 'SIGTERM') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}

try {
  await server.listen()
  server.printUrls()
  desktop = npm(['run', 'dev'], { detached: !windows, env: { ...process.env, MAPLETOOLS_WEB_URL: '' } })
  process.once('SIGINT', stopDesktop)
  process.once('SIGTERM', stopDesktop)
  const [code, signal] = await once(desktop, 'exit')
  process.exitCode = code ?? (signal ? 0 : 1)
} finally {
  process.removeListener('SIGINT', stopDesktop)
  process.removeListener('SIGTERM', stopDesktop)
  try { stopDesktop() }
  finally { await server.close() }
}
