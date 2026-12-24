// 维护模式：普通访客被挡；维护页资源放行；已登录管理员、持有维护口令的浏览器放行；口令轮换后旧 cookie 作废；离线单文件零外链。
process.env.DATA_DIR = process.env.DATA_DIR || `/tmp/mt-maint-test-${process.pid}`
process.env.FEEDBACK_ADMIN_USER_IDS = '1'
const { Hono } = await import('hono')
const { default: auth } = await import('../server/auth')
const { maintenanceMode } = await import('../server/maintenance')
const { buildOfflineMaintenancePage } = await import('../server/maintenance-page')
const { dataDir } = await import('../server/data-dir')
const { writeFileSync, rmSync } = await import('node:fs')
const { join } = await import('node:path')

const app = new Hono()
app.use('*', maintenanceMode())
app.get('/api/health', (c) => c.json({ ok: true }))
app.get('/api/ping', (c) => c.json({ ok: true }))
app.get('/assets/sagiri-full.webp', (c) => c.text('art'))
app.get('/logo.png', (c) => c.text('logo'))
app.get('/favicon-32.png', (c) => c.text('fav'))
app.get('/favicon.ico', (c) => c.text('ico'))
app.get('/assets/index-test.js', (c) => c.text('js'))
app.get('/about.html', (c) => c.html('about'))
app.get('/', (c) => c.html('home'))

const flag = join(dataDir, 'MAINTENANCE')
const ok = (cond: boolean, msg: string): void => { if (!cond) { console.error('FAIL', msg); process.exit(1) } console.log('ok  ', msg) }
const get = (path: string, cookie = '', html = false) =>
  app.request(path, { headers: { cookie, 'x-real-ip': '5.5.5.5', ...(html ? { accept: 'text/html' } : {}) } })
const register = async (name: string): Promise<string> => {
  const r = await auth.request('/register', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '8.8.8.8' }, body: JSON.stringify({ username: name, password: 'pass1234', confirm: 'pass1234' }) })
  return (r.headers.get('set-cookie') ?? '').split(';')[0]
}

const adminCookie = await register('admin1')
const userCookie = await register('someone')

ok((await get('/api/ping')).status === 200, '没开维护：正常放行')

writeFileSync(flag, '')
ok((await get('/api/ping')).status === 503, '空文件：接口 503')
const pageRes = await get('/', '', true)
const pageHtml = await pageRes.text()
ok(pageRes.status === 503, '空文件：页面 503')
ok(pageRes.headers.get('content-security-policy') === "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'", '维护页 CSP 放行内联样式与纸噪点 data URI')
ok(pageHtml.includes('番外小站') && pageHtml.includes('纱雾正在整理小站') && pageHtml.includes('href="">刷新页面</a>'), '维护页包含品牌、标题与无图标刷新链接')
ok(!/<script\b/i.test(pageHtml) && !/<svg\b/i.test(pageHtml) && !pageHtml.includes('maint-key'), '维护页零脚本、无按钮图标、不泄露口令')
ok(pageHtml.includes('src="/assets/sagiri-full.webp"') && pageHtml.includes('src="/logo.png"') && pageHtml.includes('href="/favicon-32.png"'), '在线维护页引用放行的站内静态资源')
for (const asset of ['/assets/sagiri-full.webp', '/logo.png', '/favicon-32.png', '/favicon.ico']) {
  ok((await get(asset)).status === 200, `维护页静态资源放行：${asset}`)
}
ok((await get('/assets/index-test.js')).status === 503, '无关前端脚本在维护期间仍被挡')
ok((await get('/about.html', '', true)).status === 503, '站内其他页面在维护期间仍被挡')
ok((await get('/api/health')).status === 200, '健康检查始终放行')
ok((await get('/api/ping', userCookie)).status === 503, '普通登录用户仍被挡')
ok((await get('/api/ping', adminCookie)).status === 200, '已登录管理员放行（空文件）')
ok((await get('/?maint-key=anything', '', true)).status === 503, '空文件没有口令可用')

writeFileSync(flag, 'secret-key-1\n')
ok((await get('/api/ping')).status === 503, '有口令：无凭据仍被挡')
ok((await get('/?maint-key=wrong', '', true)).status === 503, '错误口令被挡')
const entry = await get('/some/page?maint-key=secret-key-1&x=1', '', true)
const cookie = (entry.headers.get('set-cookie') ?? '').split(';')[0]
ok(entry.status === 302 && entry.headers.get('location') === '/some/page?x=1', '正确口令：跳转并抹掉口令参数')
ok(/HttpOnly/i.test(entry.headers.get('set-cookie') ?? ''), 'cookie 是 httpOnly')
ok((await get('/api/ping', cookie)).status === 200, '带 cookie 的浏览器整站放行（含接口）')
ok((await get('/', cookie, true)).status === 200, '带 cookie 的浏览器可打开页面')
ok((await get('/api/ping', userCookie)).status === 503, '普通用户不因此放行')

writeFileSync(flag, 'secret-key-2')
ok((await get('/api/ping', cookie)).status === 503, '口令轮换后旧 cookie 作废')

const offlineHtml = buildOfflineMaintenancePage()
ok(offlineHtml.includes('纱雾正在整理小站') && offlineHtml.includes('href="">刷新页面</a>'), '离线单文件共用同一模板')
ok(offlineHtml.includes('href="data:image/png;base64,') && offlineHtml.includes('src="data:image/webp;base64,'), '离线单文件内联图标与立绘 data URI')
const srcUrls = [...offlineHtml.matchAll(/\bsrc="([^"]*)"/g)].map((m) => m[1])
const hrefUrls = [...offlineHtml.matchAll(/\bhref="([^"]*)"/g)].map((m) => m[1])
const cssUrls = [...offlineHtml.matchAll(/\burl\((?:"([^"]+)"|'([^']+)'|([^)'"]+))\)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '')
ok(srcUrls.length === 2 && srcUrls.every((u) => u.startsWith('data:')), '离线单文件所有 img src 均为 data URI')
ok(hrefUrls.length === 2 && hrefUrls.every((u) => u === '' || u.startsWith('data:')), '离线单文件所有 href 仅含空刷新或 data URI')
ok(cssUrls.length === 1 && cssUrls.every((u) => u.startsWith('data:')), '离线单文件所有 CSS url() 均为 data URI')
ok(!/<script\b/i.test(offlineHtml) && !/<svg\b/i.test(offlineHtml), '离线单文件零脚本、无按钮图标')

rmSync(flag)
ok((await get('/api/ping')).status === 200, '关闭维护后恢复')
process.exit(0)
