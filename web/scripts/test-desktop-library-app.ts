import assert from 'node:assert/strict'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { unzipSync } from 'fflate'
import { DEVELOPMENT_LOGIN } from '../shared/development-account'

const root = resolve('..')
const dataDir = await mkdtemp(join(tmpdir(), 'maple-library-app-test-'))
process.env.DATA_DIR = join(dataDir, 'server')
process.env.AUTH_SECRET = randomBytes(48).toString('hex')
process.env.EMAIL_MODE = 'disabled'
process.env.NODE_ENV = 'development'
const { default: auth, seedLocalDevelopmentAccount } = await import('../server/auth')
const { default: tracks } = await import('../server/tracks')
const { default: backup } = await import('../server/backup')
const { default: judge } = await import('../server/order-judge')
const { db } = await import('../server/db')
const web = new Hono()
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const hash = createHash('sha1').update(png).digest('hex')
let davReads = 0
let corruptBackup = false
const bulkWrites: { id: string; entries: number; bytes: number }[] = []
let interruptBulk = false
let snapshotReads = 0
let capturePriority = false
const priorityWrites: { data: { bgmId: number }[]; deletedIds: number[]; playbackChanges: { bgmId: number }[] }[] = []
web.use('/api/tracks/sync', async (c, next) => {
  if (c.req.method === 'GET') snapshotReads++
  if (c.req.method !== 'PATCH' || (!interruptBulk && !capturePriority)) return next()
  const body = await c.req.raw.clone().text()
  const batch = JSON.parse(body) as (typeof priorityWrites)[number] & { batchId: string; privateChanges: { id: string }[] }
  if (capturePriority) priorityWrites.push(batch)
  if (interruptBulk) bulkWrites.push({ id: batch.batchId, entries: batch.privateChanges.length, bytes: Buffer.byteLength(body) })
  await next()
  // Simulate a lost response after the server has already committed the batch.
  if (interruptBulk && bulkWrites.length === 2 && c.res.ok) c.res = c.json({ error: '测试中断（HTTP 503）' }, 503)
})
web.get('/test-dav/:name', c => {
  davReads++
  return c.body(null, 503)
})
web.use('/api/backup/export', (c, next) => corruptBackup ? c.body(new Uint8Array([80, 75, 3, 4])) : next())
web.route('/api/auth', auth)
web.route('/api/tracks', tracks)
web.route('/api/backup', backup)
web.route('/api/order-judge', judge)
web.use('/fixture-renderer/*', serveStatic({
  root: join(root, 'out', 'renderer'), rewriteRequestPath: path => path.replace(/^\/fixture-renderer/, ''),
}))
const developmentFixture = process.argv.includes('--fixture-development-site')
if (developmentFixture) await seedLocalDevelopmentAccount()
const server = serve({ fetch: web.fetch, hostname: '127.0.0.1', port: 0 })
if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve))
const address = server.address()
assert(address && typeof address === 'object')
const origin = `http://127.0.0.1:${address.port}`
if (developmentFixture) {
  process.send?.(origin)
  await new Promise<void>(resolve => process.once('message', () => resolve()))
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  db.close()
  process.exit(0)
}
const password = randomBytes(16).toString('hex')
const register = async (username: string) => {
  const res = await fetch(origin + '/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password, confirm: password }),
  })
  assert.equal(res.status, 200, await res.clone().text())
  return res.headers.get('set-cookie')!.split(';')[0]
}
let alice = await register('localalice')
await register('localbob')
const request = (path: string, data?: object) => fetch(origin + path, {
  method: data ? 'PUT' : 'GET', headers: { Cookie: alice, 'Content-Type': 'application/json' },
  body: data && JSON.stringify(data),
})
const episode = () => request('/api/tracks/sync').then(res => res.json()).then(body => Number(body.data.find((row: { bgmId: number }) => row.bgmId === -410)?.episode))
const clientProcesses = new Set<ChildProcess>()
let developmentServer: ChildProcess | undefined
const electron = createRequire(import.meta.url)('electron') as string
const end = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return
  const stopped = new Promise<void>(resolve => child.once('exit', () => resolve()))
  child.kill()
  await stopped
}
async function until<T>(fn: () => Promise<T>, desc: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await wait(90)
  }
  throw new Error('等待超时：' + desc)
}
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

async function boot(profile: string, developmentOrigin = '', sourceRenderer = false) {
  const directory = join(dataDir, profile)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'app_settings.json'), JSON.stringify({ autoUpdateCheckEnabled: false }))
  const port = await freePort()
  const rendererUrl = sourceRenderer ? origin + '/fixture-renderer/index.html' : undefined
  if (rendererUrl) assert.equal((await fetch(rendererUrl)).status, 200, 'isolated source renderer entry')
  const child = spawn(electron, ['.', '--disable-gpu', `--remote-debugging-port=${port}`], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, MAPLETOOLS_TEST_USER_DATA: directory, MAPLETOOLS_WEB_URL: developmentOrigin,
      ELECTRON_RENDERER_URL: rendererUrl,
      MAPLETOOLS_TEST_PRODUCTION_WEB_URL: origin, MAPLETOOLS_TEST_WEBDAV_URL: origin + '/test-dav/' },
  })
  clientProcesses.add(child)
  let stderr = ''
  child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-3000) })
  const target = await until(async () => {
    if (child.exitCode !== null) throw new Error('Electron 已退出 ' + stderr)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const pages = await res.json() as { url: string; webSocketDebuggerUrl: string }[]
      return pages.find(item => item.url.includes('/renderer/index.html') || item.url.includes('/fixture-renderer/index.html'))
    } catch { return undefined }
  }, 'Electron 调试窗口')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let nextId = 0
  const evalJS = (expression: string) => new Promise<unknown>((resolve, reject) => {
    const id = ++nextId
    const receive = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data))
      if (message.id !== id) return
      ws.removeEventListener('message', receive)
      if (message.error || message.result?.exceptionDetails) {
        reject(new Error(message.result?.exceptionDetails?.exception?.description ?? 'Electron 脚本执行失败'))
      } else resolve(message.result.result.value)
    }
    ws.addEventListener('message', receive)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  })
  await until(() => evalJS("document.title === '番外小站' && Boolean(window.webAccountApi)"), 'Electron 渲染入口已加载')
  const view = async (path: string) => { await evalJS(`location.hash = ${JSON.stringify('#/' + path)}`) }
  const text = (value: string) => until(() => evalJS(`document.body.innerText.includes(${JSON.stringify(value)})`), value)
  const login = (username: string, credential = password) => evalJS(`window.webAccountApi.login(${JSON.stringify({ username, password: credential })})`)
  const click = (content: string) => evalJS(`Array.from(document.querySelectorAll('button')).find(el => el.getClientRects().length && [el.textContent.trim(), el.lastChild?.textContent.trim()].includes(${JSON.stringify(content)}))?.click()`)
  const choose = (category: string, label: string) => evalJS(`Array.from(document.querySelectorAll('[role=group][aria-label="${category}"] button')).find(el => el.textContent.trim() === ${JSON.stringify(label)})?.click()`)
  const submitAuth = () => evalJS("document.querySelector('dialog[open] button[type=submit]')?.click()")
  const closeAuth = () => evalJS("document.querySelector('dialog[open] button[aria-label=关闭]')?.click()")
  const dialogOpen = () => evalJS("Boolean(document.querySelector('dialog[open]'))")
  const fillLogin = (username: string, credential: string, confirm?: string) => {
    const fields = { 'input[autocomplete="username"]': username, 'input[type="password"]': credential,
      ...(confirm !== undefined ? { 'label:last-of-type input': confirm } : {}) }
    return evalJS(`(() => {
      const form = document.querySelector('dialog[open] form')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      for (const [selector, value] of Object.entries(${JSON.stringify(fields)})) {
        const field = form.querySelector(selector)
        setter.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })()`)
  }
  const advance = () => evalJS(`document.querySelector('[data-track-id="-410"] button[title="看下一集"]')?.click()`)
  const network = (online: boolean) => evalJS(`Object.defineProperty(navigator, 'onLine', { configurable: true, value: ${online} }); dispatchEvent(new Event('${online ? 'online' : 'offline'}'))`)
  const stop = async () => { ws.close(); await end(child) }
  return { directory, evalJS, view, text, login, click, choose, submitAuth, closeAuth, dialogOpen, fillLogin, advance, network, stop }
}

try {
  await request('/api/tracks/-411', { status: 'plan', title: 'Web 旧追番' })
  await mkdir(join(dataDir, 'pc-one', 'covers'), { recursive: true })
  const cover = join(dataDir, 'pc-one', 'covers', 'old.png')
  await writeFile(cover, png)
  await mkdir(join(dataDir, 'pc-one', 'miaoyu-images'), { recursive: true })
  await writeFile(join(dataDir, 'pc-one', 'miaoyu-images', hash + '.png'), png)
  await writeFile(join(dataDir, 'pc-one', 'webdav_config.json'), JSON.stringify({ account: 'dav-fixture', appPassword: 'test-local', remotePath: '' }))
  const coverRef = 'archivist://local/' + cover.replace(/\\/g, '/').replace(/^\//, '').split('/').map(encodeURIComponent).join('/')
  let pc = await boot('pc-one')
  await pc.evalJS(`localStorage.setItem('maple-anime-tracks-v1', JSON.stringify([{ bgmId: -410, title: '桌面旧追番', status: 'watching', episode: 1, cover: ${JSON.stringify(coverRef)}, notes: ['历史备注'] }])); localStorage.setItem('maple-log-data-v1', JSON.stringify([{id: 1, title: '锦囊旧记录'}])); localStorage.setItem('maple-miaoyu-data-v1', JSON.stringify([{id: 'older-post', text: '旧妙语', images: [{hash: '${hash}', ext: 'png'}], comments: []}])); true`)
  await pc.view('settings?section=sync')
  await pc.text('番外小站账号')
  assert.equal(await pc.evalJS("window.webAccountApi.status().then(s => s.environment)"), 'production')
  assert.equal(await pc.evalJS("document.body.innerText.includes('坚果云') || Boolean(window.webdavApi)"), false)
  for (const page of ['my-anime', 'homework', 'miaoyu']) {
    await pc.view(page)
    await pc.text('登录番外小站')
    assert.equal(await pc.evalJS("document.activeElement.getAttribute('autocomplete')"), 'username')
    await pc.closeAuth()
    assert.equal(await pc.dialogOpen(), false)
  }
  await pc.view('my-anime')
  await pc.text('桌面旧追番')
  assert.equal(await pc.dialogOpen(), false)
  await pc.click('登录后自动同步')
  await pc.fillLogin('localalice', 'fixture-password-mismatch')
  await pc.submitAuth()
  await pc.text('用户名或密码错误')
  await pc.fillLogin('localalice', password)
  await pc.submitAuth()
  await pc.text('查看迁移方案')
  assert.equal(await pc.dialogOpen(), false)
  console.log('PASS all three entry pages prompt for login, allow local use, and surface rejected credentials')
  await pc.click('查看迁移方案')
  await pc.choose('动画', '合并')
  await pc.click('备份并迁移')
  await pc.text('桌面旧追番')
  await pc.text('Web 旧追番')
  await until(async () => (await episode()) === 1, '迁入桌面进度')
  await until(async () => (await request('/api/tracks/-410/cover-file')).status === 200, '旧封面上传')
  assert.equal(davReads, 0)
  const scope = (await readdir(join(pc.directory, 'desktop-library', 'migration-backups')))[0]
  const dated = (await readdir(join(pc.directory, 'desktop-library', 'migration-backups', scope)))[0]
  const bundle = join(pc.directory, 'desktop-library', 'migration-backups', scope, dated)
  assert.equal((await readFile(join(bundle, 'web.zip'))).subarray(0, 2).toString(), 'PK')
  assert.equal(await readFile(join(bundle, 'complete'), 'utf8'), '1')
  assert.match(await readFile(join(bundle, 'sources.json'), 'utf8'), /历史备注/)
  assert.deepEqual(await readFile(join(bundle, hash + '.png')), png)
  console.log('PASS Electron migration prompts once and verifies local and web backups')

  await mkdir(join(dataDir, 'pc-two'), { recursive: true })
  await writeFile(join(dataDir, 'pc-two', 'webdav_config.json'), JSON.stringify({ account: 'dav-fixture', appPassword: 'test-local', remotePath: '' }))
  const other = await boot('pc-two')
  await other.login('localalice')
  await other.view('my-anime')
  await other.text('桌面旧追番')
  await other.view('homework')
  await other.click('记录')
  await other.text('锦囊旧记录')
  await other.view('miaoyu')
  await other.text('旧妙语')
  assert.deepEqual(await readFile(join(other.directory, 'miaoyu-images', hash + '.png')), png)
  assert.equal(await other.evalJS("document.body.innerText.includes('查看迁移方案')"), false)
  await pc.network(false)
  await pc.advance()
  await pc.text('离线')
  await until(async () => {
    const files = await readdir(join(pc.directory, 'desktop-library'))
    const file = files.find(name => name.endsWith('.json'))
    if (!file) return false
    const raw = JSON.parse(await readFile(join(pc.directory, 'desktop-library', file), 'utf8'))
    return raw.working.tracks['-410'].episode === 2
  }, '离线记录写盘')
  assert.equal(await episode(), 1)
  await pc.stop()
  assert.equal((await request('/api/tracks/-410', { episode: 4 })).status, 200)
  pc = await boot('pc-one')
  await pc.view('my-anime')
  await pc.text('已同步')
  assert.equal(await pc.evalJS("document.body.innerText.includes('项旧改动')"), false)
  assert.equal(davReads, 0)
  assert.equal(await episode(), 4)
  await pc.advance()
  await until(async () => (await episode()) === 5, '同步恢复后的新改动')
  console.log('PASS Electron offline write survives restart and reconciles a concurrent web edit')

  db.prepare('UPDATE users SET token_version = token_version + 1 WHERE username = ?').run('localalice')
  await pc.evalJS("dispatchEvent(new Event('focus'))")
  await pc.text('重新登录番外小站')
  assert.equal(await pc.evalJS("document.activeElement.getAttribute('autocomplete')"), 'current-password')
  await pc.closeAuth()
  await pc.text('桌面旧追番')
  assert.equal(await pc.dialogOpen(), false)
  console.log('PASS expired sessions prompt with the account name and keep the cached library usable')

  await pc.evalJS('window.webAccountApi.logout()')
  await pc.login('localbob')
  await pc.text('已同步')
  assert.equal(await pc.evalJS("document.body.innerText.includes('桌面旧追番')"), false)
  assert.equal(await pc.evalJS("Boolean(document.querySelector('button[title=\"上传追番到坚果云\"]'))"), false)
  console.log('PASS second desktop reads all three collections, skips the imported archive, and isolates accounts')

  const failedBackup = await boot('pc-corrupt-backup')
  await failedBackup.evalJS("localStorage.setItem('maple-log-data-v1', JSON.stringify([{id: 999, title: '待校验的本机记录'}]))")
  const bobBefore = await fetch(origin + '/api/tracks/sync?desktop=1', { headers: { Cookie: await fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'localbob', password }),
  }).then(res => res.headers.get('set-cookie')!.split(';')[0]) } }).then(res => res.json())
  await failedBackup.login('localbob')
  await failedBackup.view('my-anime')
  await failedBackup.text('查看迁移方案')
  await failedBackup.click('查看迁移方案')
  corruptBackup = true
  capturePriority = true
  await failedBackup.click('备份并迁移')
  await failedBackup.text('查看同步问题')
  assert.equal(priorityWrites.length, 0)
  assert.equal(bobBefore.privateData.log?.['999'], undefined)
  corruptBackup = false
  capturePriority = false
  await failedBackup.stop()
  console.log('PASS archive verification failure sends no account writes')
  await other.stop()
  await pc.stop()
  const freshLogin = await fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'localalice', password }),
  })
  assert.equal(freshLogin.status, 200)
  alice = freshLogin.headers.get('set-cookie')!.split(';')[0]

  developmentServer = fork(fileURLToPath(import.meta.url), ['--fixture-development-site'], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const devOrigin = await new Promise<string>((resolve, reject) => {
    developmentServer!.once('message', address => resolve(String(address)))
    developmentServer!.once('exit', code => reject(new Error('独立开发站提前退出 ' + code)))
  })
  const devLogin = await fetch(devOrigin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: DEVELOPMENT_LOGIN, password: DEVELOPMENT_LOGIN }),
  })
  assert.equal(devLogin.status, 200)
  const devCookie = devLogin.headers.get('set-cookie')!.split(';')[0]
  const devEpisode = async () => {
    const res = await fetch(devOrigin + '/api/tracks/sync', { headers: { Cookie: devCookie } })
    assert.equal(res.status, 200)
    return (await res.json()).data[0].episode
  }
  const writeDev = await fetch(devOrigin + '/api/tracks/-410', {
    method: 'PUT', headers: { Cookie: devCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'watching', title: '开发站追番', episode: 21 }),
  })
  assert.equal(writeDev.status, 200)

  let alternate = await boot('pc-environments', devOrigin)
  await alternate.view('settings?section=sync')
  await alternate.text('番外小站账号')
  assert.equal(await alternate.evalJS("document.body.innerText.includes('数据环境') || 'setEnvironment' in window.webAccountApi"), false)
  assert.equal(await alternate.evalJS("window.webAccountApi.status().then(s => s.environment === 'production' && !s.loggedIn)"), true)
  await register(DEVELOPMENT_LOGIN)
  assert.equal((await alternate.login(DEVELOPMENT_LOGIN) as { origin: string }).origin, origin)
  await alternate.text(DEVELOPMENT_LOGIN)
  await alternate.click('退出登录')
  await until(() => alternate.evalJS("window.webAccountApi.status().then(s => !s.loggedIn)"), '退出同名正式站账号')
  await alternate.view('homework')
  await alternate.text('登录番外小站')
  await alternate.click('注册')
  await alternate.text('注册番外小站账号')
  await alternate.fillLogin('passwordonly', DEVELOPMENT_LOGIN, password)
  await alternate.submitAuth()
  await alternate.text('两次输入的密码不一致')
  await alternate.fillLogin(DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await alternate.submitAuth()
  await alternate.text('请为正式账号使用其他密码')
  await alternate.fillLogin('passwordonly', DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await alternate.submitAuth()
  await until(() => alternate.evalJS(`window.webAccountApi.status().then(s => s.loggedIn && s.username === 'passwordonly' && s.origin === ${JSON.stringify(origin)})`), '桌面注册后自动登录正式站')
  await alternate.text('已同步')
  console.log('PASS Electron registers and signs in on the production origin even with a development origin configured')
  await alternate.view('settings?section=sync')
  await alternate.text('passwordonly')
  await alternate.click('退出登录')
  await until(() => alternate.evalJS("window.webAccountApi.status().then(s => !s.loggedIn)"), '退出正式站账号')
  await alternate.view('my-anime')
  await alternate.text('登录番外小站')
  await alternate.fillLogin('localalice', password)
  await alternate.submitAuth()
  await alternate.text('桌面旧追番')
  const productionAccount = await alternate.evalJS('window.webAccountApi.status()') as { accountId: number; origin: string }
  await alternate.network(false)
  await alternate.advance()
  await alternate.text('离线')
  assert.equal(await episode(), 5)

  await alternate.view('settings?section=sync')
  await alternate.text('退出登录')
  await alternate.click('退出登录')
  await until(() => alternate.evalJS("window.webAccountApi.status().then(s => !s.loggedIn)"), '退出正式站以登录测试账号')
  await alternate.network(true)
  await alternate.view('my-anime')
  await alternate.text('登录番外小站')
  await alternate.fillLogin(DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await alternate.submitAuth()
  await alternate.text('开发站追番')
  await alternate.text('开发环境')
  await alternate.text('已同步')
  assert.equal(await alternate.evalJS("document.body.innerText.includes('桌面旧追番')"), false)
  const developmentAccount = await alternate.evalJS('window.webAccountApi.status()') as { accountId: number; origin: string }
  assert.equal(developmentAccount.accountId, productionAccount.accountId)
  assert.notEqual(developmentAccount.origin, productionAccount.origin)
  const staleRequest = await alternate.evalJS(`window.desktopLibraryApi.snapshot(${JSON.stringify(productionAccount)}).then(() => 'unexpected', error => error.message)`)
  assert.match(String(staleRequest), /数据环境已切换/)
  assert.equal(await episode(), 5)
  assert.equal(davReads, 0)

  await alternate.network(false)
  await alternate.advance()
  await alternate.text('离线')
  await alternate.view('settings?section=sync')
  await alternate.text('退出登录')
  await alternate.click('退出登录')
  await until(() => alternate.evalJS("window.webAccountApi.status().then(s => s.environment === 'production' && !s.loggedIn)"), '退出开发站后回到正式站未登录状态')
  await alternate.network(true)
  await alternate.view('my-anime')
  await alternate.text('登录番外小站')
  await alternate.fillLogin('localalice', password)
  await alternate.submitAuth()
  await alternate.text('桌面旧追番')
  await until(async () => (await episode()) === 6, '只向正式站恢复离线改动')
  assert.equal(await devEpisode(), 21)
  await alternate.stop()
  alternate = await boot('pc-environments', devOrigin)
  await alternate.view('my-anime')
  await alternate.text('桌面旧追番')
  assert.equal(await alternate.evalJS("window.webAccountApi.status().then(s => s.environment)"), 'production')
  await alternate.login(DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await alternate.text('开发站追番')
  await until(async () => (await devEpisode()) === 22, '只向开发站恢复离线改动')
  assert.equal(await episode(), 6)
  await alternate.stop()
  alternate = await boot('pc-environments', devOrigin)
  await alternate.view('my-anime')
  await alternate.text('开发站追番')
  assert.equal(await alternate.evalJS("window.webAccountApi.status().then(s => s.environment === 'development' && s.loggedIn)"), true)
  await alternate.stop()
  console.log('PASS source login requires both test credentials and isolates offline edits across logins and restarts')

  const oldProfile = join(dataDir, 'pc-legacy-environment')
  await mkdir(oldProfile, { recursive: true })
  await writeFile(join(oldProfile, 'web_account.json'), JSON.stringify({
    environment: 'development', developmentOrigin: devOrigin, legacyOrigin: devOrigin,
    accounts: { [devOrigin]: { token: devCookie.slice(devCookie.indexOf('=') + 1), username: DEVELOPMENT_LOGIN, accountId: 1 } },
  }))
  const legacyContext = await boot('pc-legacy-environment')
  await legacyContext.view('settings?section=sync')
  await legacyContext.text('番外小站账号')
  assert.equal(await legacyContext.evalJS("window.webAccountApi.status().then(s => s.environment === 'production' && !s.loggedIn)"), true)
  await legacyContext.evalJS("localStorage.setItem('maple-log-data-v1', JSON.stringify([{id: 702, title: '开发环境本机记录'}]))")
  await legacyContext.view('homework')
  await legacyContext.text('登录番外小站')
  await legacyContext.fillLogin(DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await legacyContext.submitAuth()
  await legacyContext.text('查看迁移方案')
  await legacyContext.click('查看迁移方案')
  await legacyContext.click('备份并迁移')
  await legacyContext.text('已同步')
  await legacyContext.click('记录')
  await legacyContext.text('开发环境本机记录')
  await legacyContext.view('my-anime')
  await legacyContext.text('开发站追番')
  await legacyContext.stop()
  console.log('PASS old manually selected development settings retain their destination and local records for a fresh test login')

  let bulk = await boot('pc-bulk')
  await bulk.evalJS(`localStorage.setItem('maple-log-data-v1', JSON.stringify(Array.from({length: 320}, (_, i) => ({
    id: 2000 + i, title: '批量记录 ' + i, note: '测'.repeat(1800),
  }))))`)
  interruptBulk = true
  await bulk.login('localalice')
  await bulk.view('my-anime')
  await bulk.text('查看迁移方案')
  await bulk.click('查看迁移方案')
  await bulk.click('备份并迁移')
  await bulk.text('查看同步问题')
  assert.equal(bulkWrites.length, 2, 'failed requests must wait for an explicit resume or restart')
  await bulk.stop()
  bulk = await boot('pc-bulk')
  await bulk.view('my-anime')
  await bulk.text('已同步')
  assert(bulkWrites.length > 3)
  assert.equal(bulkWrites[1].id, bulkWrites[2].id, 'restart must replay only the unacknowledged batch')
  assert(bulkWrites.every(batch => batch.entries <= 128 && batch.bytes < 513 * 1024))
  const bulkSnapshot = await request('/api/tracks/sync?desktop=1').then(res => res.json())
  const savedLogs = Object.keys(bulkSnapshot.privateData.log).filter(id => Number(id) >= 2000 && Number(id) < 2320)
  assert.equal(savedLogs.length, 320)
  assert.equal(bulkSnapshot.privateData.log['2319'].note, '测'.repeat(1800))
  await bulk.stop()
  interruptBulk = false
  console.log('PASS large desktop migration resumes its last unacknowledged batch after restart without losing records')

  const priorityCookie = await register('webprimary')
  const accountRequest = (path: string, method = 'GET', body?: object) => fetch(origin + path, {
    method, headers: { Cookie: priorityCookie, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const getPrioritySnapshot = async () => {
    const result = await accountRequest('/api/tracks/sync?desktop=1')
    assert.equal(result.status, 200)
    return result.json()
  }
  const empty = await getPrioritySnapshot()
  const projectId = '12345678-1234-4321-abcd-123456789012'
  db.prepare('INSERT INTO order_judge_projects (id,user_id,title,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run(projectId, empty.accountId, '账号评估项目', Date.now(), Date.now())
  const seeded = await accountRequest('/api/tracks/sync', 'PATCH', {
    accountId: empty.accountId, baseRev: empty.rev, desktopSchema: 1, batchId: 'web-first-fixture', deletedIds: [],
    data: [
      { bgmId: -901, title: '网页动画', status: 'watching', episode: 12, cover: 'https://example.test/web-cover.png', extra: { notes: ['网页备注'] } },
      { bgmId: -902, title: '网页漫画', status: 'watching', episode: 5, extra: { subjectType: 'manga' } },
      { bgmId: -903, title: '网页旧小说', status: 'plan', extra: { subjectType: 'novel' } },
      { bgmId: -906, title: '待替换的网页小说', status: 'plan', extra: { subjectType: 'novel' } },
    ],
    privateChanges: [{ collection: 'recommendations', id: 'rec-web', value: { id: 'rec-web', bgmId: -901, title: '网页推荐', toWhom: '测试读者' } }],
  })
  assert.equal(seeded.status, 200, await seeded.text())
  const webCover = Buffer.concat([png, Buffer.from('fixture web cover')])
  const coverForm = new FormData()
  coverForm.set('file', new Blob([Uint8Array.from(webCover)], { type: 'image/png' }), 'cover.png')
  assert.equal((await fetch(origin + '/api/tracks/-903/cover', {
    method: 'POST', headers: { Cookie: priorityCookie }, body: coverForm,
  })).status, 200)
  const priorityDir = join(dataDir, 'pc-web-first')
  await mkdir(join(priorityDir, 'covers'), { recursive: true })
  await writeFile(join(priorityDir, 'covers', 'desktop-only.png'), png)
  await writeFile(join(priorityDir, 'webdav_config.json'), JSON.stringify({ account: 'dav-fixture', appPassword: 'test-local', remotePath: '' }))
  const savedOnlyCover = 'archivist://local/' + join(priorityDir, 'covers', 'desktop-only.png').replace(/\\/g, '/').replace(/^\//, '').split('/').map(encodeURIComponent).join('/')
  const installed = await boot('pc-web-first')
  await installed.evalJS(`localStorage.setItem('maple-anime-tracks-v1', JSON.stringify(${JSON.stringify([
    { bgmId: -901, title: '本机动画版本', status: 'plan', episode: 2, notes: ['本机动画备注'], cover: savedOnlyCover },
    { bgmId: -902, title: '本机漫画版本', subjectType: 'manga', status: 'watching', episode: 3, notes: ['补充漫画备注'], updatedAt: '2025-12-01T00:00:00Z' },
    { bgmId: -903, title: '本机小说', subjectType: 'novel', status: 'watching', novelChapter: '17', cover: savedOnlyCover },
    { bgmId: -904, title: '本机独有动画', status: 'plan', cover: savedOnlyCover },
    { bgmId: -908, title: '本机独有小说', subjectType: 'novel', status: 'plan' },
  ])})); localStorage.setItem('maple-anime-recommendations-v1', JSON.stringify([{id: 'rec-device', bgmId: -904, title: '本机推荐', toWhom: '测试读者'}])); localStorage.setItem('maple-log-data-v1', JSON.stringify([{id: 823, title: '本机锦囊'}])); localStorage.setItem('maple-miaoyu-data-v1', JSON.stringify([{id: 'post-device', text: '本机妙语', comments: [], images: []}]))`)
  const installedStorage = join(priorityDir, 'Local Storage', 'leveldb')
  await until(async () => {
    const files = (await readdir(installedStorage)).filter(name => /^\d+\.(log|ldb)$/.test(name))
    const data = await Promise.all(files.map(file => readFile(join(installedStorage, file))))
    return data.some(bytes => bytes.includes(Buffer.from('maple-anime-tracks-v1')))
      && data.some(bytes => bytes.includes(Buffer.from('maple-miaoyu-data-v1')))
  }, '安装版浏览器数据已持久化')
  await installed.stop()
  const priority = await boot('pc-web-first', '', true)
  await priority.evalJS("localStorage.setItem('maple-anime-tracks-v1', JSON.stringify([{bgmId: -990, title: '源码浏览器独有旧记录', status: 'plan'}]))")
  capturePriority = true
  await priority.login('webprimary')
  await priority.view('homework')
  await priority.text('查看迁移方案')
  await priority.click('查看迁移方案')
  await priority.text('迁移到 webprimary')
  await priority.text('桌面数据来自已安装的桌面版')
  assert.equal(await priority.evalJS("document.querySelector('[aria-label=动画] button[aria-pressed=true]').textContent.trim()"), '网页')
  assert.equal(await priority.evalJS("document.querySelectorAll('[role=dialog] tbody tr').length"), 7)
  const readsAtPreview = snapshotReads
  await priority.evalJS("dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange'))")
  await priority.network(false)
  await priority.network(true)
  await wait(4500)
  assert.equal(await priority.evalJS("Boolean(document.querySelector('[aria-labelledby=migration-heading]'))"), true)
  assert.equal(snapshotReads, readsAtPreview)
  assert.equal(priorityWrites.length, 0)
  await priority.click('稍后')
  await priority.click('查看迁移方案')
  await priority.text('迁移到 webprimary')
  const updated = await accountRequest('/api/tracks/-901', 'PUT', { status: 'watching', title: '网页动画', episode: 15 })
  assert.equal(updated.status, 200)
  const before = await getPrioritySnapshot()
  await priority.choose('小说', '桌面')
  await priority.choose('接单评估', '桌面')
  await priority.click('备份并迁移')
  await priority.text('迁移到 webprimary')
  assert.equal(priorityWrites.length, 0, 'a concurrent edit must invalidate the approved preview')
  await priority.choose('小说', '桌面')
  assert.deepEqual(await priority.evalJS("Array.from(document.querySelector('[aria-label=小说]').closest('tr').querySelectorAll('td')).slice(2).map(td => td.textContent.trim())"), ['1 / 0', '1 / 0', '1 / 0'])
  await priority.click('备份并迁移')
  await priority.text('已同步')
  const judgeProjects = await accountRequest('/api/order-judge').then(response => response.json())
  assert.equal(judgeProjects.projects[0]?.id, projectId)
  const after = await getPrioritySnapshot()
  assert.deepEqual(after.data.filter((row: { subjectType: string }) => row.subjectType === 'anime'),
    before.data.filter((row: { subjectType: string }) => row.subjectType === 'anime'))
  assert.equal(after.data.find((row: { bgmId: number }) => row.bgmId === -902).episode, 5)
  assert.deepEqual(after.data.find((row: { bgmId: number }) => row.bgmId === -902).extra.notes, ['补充漫画备注'])
  assert.equal(after.data.find((row: { bgmId: number }) => row.bgmId === -903).extra.novelChapter, '17')
  assert.equal(after.data.find((row: { bgmId: number }) => row.bgmId === -906), undefined)
  assert.deepEqual(Buffer.from(await (await accountRequest('/api/tracks/-903/cover-file')).arrayBuffer()), png)
  assert.equal(after.privateData.recommendations['rec-device'].title, '本机推荐')
  assert.equal(after.privateData.recommendations['rec-web'].title, '网页推荐')
  assert.equal(after.privateData.log['823'].title, '本机锦囊')
  assert.equal(after.privateData.miaoyu['post-device'].text, '本机妙语')
  assert(priorityWrites.every(batch => !batch.data.some(row => [-901, -904, -905].includes(row.bgmId))
    && !batch.playbackChanges.some(row => [-901, -904, -905].includes(row.bgmId))
    && batch.deletedIds.every(id => id === -906)))
  const priorityBackup = join(priority.directory, 'desktop-library', 'migration-backups')
  const priorityScope = (await readdir(priorityBackup))[0]
  const priorityDated = (await readdir(join(priorityBackup, priorityScope)))[0]
  const priorityBundle = join(priorityBackup, priorityScope, priorityDated)
  assert.equal(await readFile(join(priorityBundle, 'complete'), 'utf8'), '1')
  assert.match(await readFile(join(priorityBundle, 'sources.json'), 'utf8'), /本机独有动画/)
  assert.deepEqual(await readFile(join(priorityBundle, hash + '.png')), png)
  const oldAccountZip = unzipSync(await readFile(join(priorityBundle, 'web.zip')))
  const originalCover = Object.entries(oldAccountZip).find(([name]) => name.startsWith('covers/-903.'))
  assert.ok(originalCover)
  assert.deepEqual(Buffer.from(originalCover[1]), webCover)
  assert.equal(await priority.evalJS("localStorage.getItem('maple-anime-tracks-v1').includes('源码浏览器独有旧记录')"), true)
  await priority.stop()
  console.log('PASS migration preview stays open without background reads and preserves web anime while migrating books and desktop libraries')
} finally {
  await Promise.all([...clientProcesses].map(end))
  if (developmentServer?.connected) {
    const closed = new Promise<void>(resolve => developmentServer!.once('exit', () => resolve()))
    developmentServer.send('close')
    await closed
  }
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  db.close()
  console.log('Isolated fixture data: ' + dataDir)
}
