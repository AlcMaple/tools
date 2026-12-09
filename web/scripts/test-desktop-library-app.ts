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
import { Hono } from 'hono'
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
const { db } = await import('../server/db')
const web = new Hono()
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const hash = createHash('sha1').update(png).digest('hex')
const davFiles: Record<string, object> = {
  'anime.json': { tracks: [{ bgmId: -412, title: '坚果云独有追番', status: 'watching', episode: 6 }],
    recommendations: [{ id: 'dav-rec', bgmId: -412, title: '坚果云推荐', toWhom: '测试读者' }] },
  'homework.json': { log: [{ id: 2, title: '坚果云锦囊记录' }] },
  'miaoyu.json': { posts: [{ id: 'dav-post', text: '坚果云妙语', comments: [], images: [{ hash, ext: 'png' }] }],
    images: { [hash + '.png']: png.toString('base64') } },
}
let davReads = 0
let davUnavailable = false
web.get('/test-dav/:name', c => {
  if (davUnavailable) return c.body(null, 503)
  if (c.req.header('Authorization') !== 'Basic ' + Buffer.from('dav-fixture:test-local').toString('base64')) return c.body(null, 401)
  const match = davFiles[c.req.param('name')]
  if (!match) return c.body(null, 404)
  davReads++
  return c.json(match)
})
web.route('/api/auth', auth)
web.route('/api/tracks', tracks)
web.route('/api/backup', backup)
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

async function boot(profile: string, developmentOrigin = '') {
  const directory = join(dataDir, profile)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'app_settings.json'), JSON.stringify({ autoUpdateCheckEnabled: false }))
  const port = await freePort()
  const child = spawn(electron, ['.', '--disable-gpu', `--remote-debugging-port=${port}`], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, MAPLETOOLS_TEST_USER_DATA: directory, MAPLETOOLS_WEB_URL: developmentOrigin,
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
      return pages.find(item => item.url.includes('/renderer/index.html'))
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
  const view = async (path: string) => { await evalJS(`location.hash = ${JSON.stringify('#/' + path)}`) }
  const text = (value: string) => until(() => evalJS(`document.body.innerText.includes(${JSON.stringify(value)})`), value)
  const login = (username: string, credential = password) => evalJS(`window.webAccountApi.login(${JSON.stringify({ username, password: credential })})`)
  const click = (content: string) => evalJS(`Array.from(document.querySelectorAll('button')).find(el => el.getClientRects().length && [el.textContent.trim(), el.lastChild?.textContent.trim()].includes(${JSON.stringify(content)}))?.click()`)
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
  return { directory, evalJS, view, text, login, click, dialogOpen, fillLogin, advance, network, stop }
}

try {
  await request('/api/tracks/-411', { status: 'plan', title: 'Web 旧追番' })
  await mkdir(join(dataDir, 'pc-one', 'covers'), { recursive: true })
  const cover = join(dataDir, 'pc-one', 'covers', 'old.png')
  await writeFile(cover, png)
  await writeFile(join(dataDir, 'pc-one', 'webdav_config.json'), JSON.stringify({ account: 'dav-fixture', appPassword: 'test-local', remotePath: '' }))
  const coverRef = 'archivist://local/' + cover.replace(/\\/g, '/').replace(/^\//, '').split('/').map(encodeURIComponent).join('/')
  let pc = await boot('pc-one')
  await pc.evalJS(`localStorage.setItem('maple-anime-tracks-v1', JSON.stringify([{ bgmId: -410, title: '桌面旧追番', status: 'watching', episode: 1, cover: ${JSON.stringify(coverRef)}, notes: ['历史备注'] }])); localStorage.setItem('maple-log-data-v1', JSON.stringify([{id: 1, title: '锦囊旧记录'}])); localStorage.setItem('maple-miaoyu-data-v1', JSON.stringify([{id: 'older-post', text: '旧妙语', images: [], comments: []}])); true`)
  await pc.view('settings?section=sync')
  await pc.text('番外小站账号')
  assert.equal(await pc.evalJS("window.webAccountApi.status().then(s => s.environment)"), 'production')
  assert.equal(await pc.evalJS("document.body.innerText.includes('坚果云') || Boolean(window.webdavApi)"), false)
  for (const page of ['my-anime', 'homework', 'miaoyu']) {
    await pc.view(page)
    await pc.text('登录番外小站')
    assert.equal(await pc.evalJS("document.activeElement.getAttribute('autocomplete')"), 'username')
    await pc.click('先在本机使用')
    assert.equal(await pc.dialogOpen(), false)
  }
  await pc.view('my-anime')
  await pc.text('桌面旧追番')
  assert.equal(await pc.dialogOpen(), false)
  await pc.click('登录后自动同步')
  await pc.fillLogin('localalice', 'fixture-password-mismatch')
  await pc.click('登录')
  await pc.text('用户名或密码错误')
  await pc.fillLogin('localalice', password)
  await pc.click('登录')
  await pc.text('合并旧记录')
  assert.equal(await pc.dialogOpen(), false)
  console.log('PASS all three entry pages prompt for login, allow local use, and surface rejected credentials')
  await pc.click('合并旧记录')
  await pc.click('备份并合并')
  await pc.text('桌面旧追番')
  await pc.text('Web 旧追番')
  await pc.text('坚果云独有追番')
  await until(async () => (await episode()) === 1, '迁入桌面进度')
  await until(async () => (await request('/api/tracks/-410/cover-file')).status === 200, '旧封面上传')
  assert.equal(davReads, 3)
  const scope = (await readdir(join(pc.directory, 'desktop-library', 'migration-backups')))[0]
  const dated = (await readdir(join(pc.directory, 'desktop-library', 'migration-backups', scope)))[0]
  const bundle = join(pc.directory, 'desktop-library', 'migration-backups', scope, dated)
  assert.equal((await readFile(join(bundle, 'web.zip'))).subarray(0, 2).toString(), 'PK')
  assert.equal(await readFile(join(bundle, 'complete'), 'utf8'), '1')
  assert.match(await readFile(join(bundle, 'sources.json'), 'utf8'), /历史备注/)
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
  await other.text('坚果云锦囊记录')
  await other.view('miaoyu')
  await other.text('旧妙语')
  await other.text('坚果云妙语')
  assert.deepEqual(await readFile(join(other.directory, 'miaoyu-images', hash + '.png')), png)
  assert.equal(await other.evalJS("document.body.innerText.includes('合并旧记录')"), false)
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
  await pc.text('1 项冲突')
  assert.equal(davReads, 6)
  assert.equal(await episode(), 4)
  await pc.click('1 项冲突')
  await pc.click('应用另一份')
  await until(async () => (await episode()) === 2, '用户选择离线进度')
  console.log('PASS Electron offline write survives restart and reconciles a concurrent web edit')

  db.prepare('UPDATE users SET token_version = token_version + 1 WHERE username = ?').run('localalice')
  await pc.evalJS("dispatchEvent(new Event('focus'))")
  await pc.text('重新登录番外小站')
  assert.equal(await pc.evalJS("document.activeElement.getAttribute('autocomplete')"), 'current-password')
  await pc.click('稍后登录')
  await pc.text('桌面旧追番')
  assert.equal(await pc.dialogOpen(), false)
  console.log('PASS expired sessions prompt with the account name and keep the cached library usable')

  await pc.evalJS('window.webAccountApi.logout()')
  await pc.login('localbob')
  await pc.text('已同步')
  assert.equal(await pc.evalJS("document.body.innerText.includes('桌面旧追番')"), false)
  assert.equal(await pc.evalJS("Boolean(document.querySelector('button[title=\"上传追番到坚果云\"]'))"), false)
  console.log('PASS second desktop reads all three collections, skips the imported archive, and isolates accounts')

  davUnavailable = true
  await mkdir(join(dataDir, 'pc-three'), { recursive: true })
  await writeFile(join(dataDir, 'pc-three', 'webdav_config.json'), JSON.stringify({ account: 'dav-fixture', appPassword: 'test-local', remotePath: '' }))
  const deferred = await boot('pc-three')
  await deferred.login('localbob')
  await deferred.view('my-anime')
  await deferred.text('查看同步问题')
  await deferred.click('查看同步问题')
  await deferred.text('HTTP 503')
  await deferred.click('先同步本机和网页')
  await deferred.text('继续迁移旧记录')
  davUnavailable = false
  await deferred.click('继续迁移旧记录')
  await deferred.text('合并旧记录')
  await deferred.click('合并旧记录')
  await deferred.click('备份并合并')
  await deferred.text('坚果云独有追番')
  console.log('PASS an unavailable legacy archive can be deferred and later migrated')
  await deferred.stop()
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
  await alternate.click('注册账号')
  await alternate.text('注册番外小站账号')
  await alternate.fillLogin('passwordonly', DEVELOPMENT_LOGIN, password)
  await alternate.click('注册')
  await alternate.text('两次输入的密码不一致')
  await alternate.fillLogin(DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await alternate.click('注册')
  await alternate.text('请为正式账号使用其他密码')
  await alternate.fillLogin('passwordonly', DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await alternate.click('注册')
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
  await alternate.click('登录')
  await alternate.text('桌面旧追番')
  const productionAccount = await alternate.evalJS('window.webAccountApi.status()') as { accountId: number; origin: string }
  await alternate.network(false)
  await alternate.advance()
  await alternate.text('离线')
  assert.equal(await episode(), 2)

  await alternate.view('settings?section=sync')
  await alternate.text('退出登录')
  await alternate.click('退出登录')
  await until(() => alternate.evalJS("window.webAccountApi.status().then(s => !s.loggedIn)"), '退出正式站以登录测试账号')
  await alternate.network(true)
  await alternate.view('my-anime')
  await alternate.text('登录番外小站')
  await alternate.fillLogin(DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await alternate.click('登录')
  await alternate.text('开发站追番')
  await alternate.text('开发环境')
  await alternate.text('已同步')
  assert.equal(await alternate.evalJS("document.body.innerText.includes('桌面旧追番')"), false)
  const developmentAccount = await alternate.evalJS('window.webAccountApi.status()') as { accountId: number; origin: string }
  assert.equal(developmentAccount.accountId, productionAccount.accountId)
  assert.notEqual(developmentAccount.origin, productionAccount.origin)
  const staleRequest = await alternate.evalJS(`window.desktopLibraryApi.snapshot(${JSON.stringify(productionAccount)}).then(() => 'unexpected', error => error.message)`)
  assert.match(String(staleRequest), /数据环境已切换/)
  assert.equal(await episode(), 2)
  assert.equal(davReads, 9)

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
  await alternate.click('登录')
  await alternate.text('桌面旧追番')
  await until(async () => (await episode()) === 3, '只向正式站恢复离线改动')
  assert.equal(await devEpisode(), 21)
  await alternate.stop()
  alternate = await boot('pc-environments', devOrigin)
  await alternate.view('my-anime')
  await alternate.text('桌面旧追番')
  assert.equal(await alternate.evalJS("window.webAccountApi.status().then(s => s.environment)"), 'production')
  await alternate.login(DEVELOPMENT_LOGIN, DEVELOPMENT_LOGIN)
  await alternate.text('开发站追番')
  await until(async () => (await devEpisode()) === 22, '只向开发站恢复离线改动')
  assert.equal(await episode(), 3)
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
  await legacyContext.click('登录')
  await legacyContext.text('合并旧记录')
  await legacyContext.click('合并旧记录')
  await legacyContext.click('备份并合并')
  await legacyContext.text('已同步')
  await legacyContext.click('记录')
  await legacyContext.text('开发环境本机记录')
  await legacyContext.view('my-anime')
  await legacyContext.text('开发站追番')
  await legacyContext.stop()
  console.log('PASS old manually selected development settings retain their destination and local records for a fresh test login')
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
