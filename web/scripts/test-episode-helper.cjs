const { chromium } = require(process.env.DOWNLOAD_BROWSER_MODULE || 'playwright')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const path = require('node:path')
const fs = require('node:fs')
const { unzipSync } = require('fflate')
const web = path.resolve(__dirname, '..')
const archive = unzipSync(fs.readFileSync(path.join(web, 'dist/episode-helper.zip')))
assert.deepEqual(Object.keys(archive).sort(), ['manifest.json', 'worker.js'])
for (const [name, data] of Object.entries(archive)) {
  assert.deepEqual(Buffer.from(data), fs.readFileSync(path.join(web, 'episode-helper', name)))
}
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'episode-test-'))
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }))
for (const [name, data] of Object.entries(archive)) fs.writeFileSync(path.join(dir, name), data)
const origin = 'https://anime.alcmaple.cn'
const app = buildSync({
  stdin: {
    contents: `
import {createRoot} from 'react-dom/client'
import {ExtensionInstall,OfficialDownload} from './src/OfficialDownload'
import {ToastRoot} from './src/Toast'
const entry=id=>({episode:id-100,url:'https://hanime1.me/download?v='+id,page:true})
const ui=(ids,scope='fixture')=><OfficialDownload onOriginal={(url,name)=>window.names.push([new URL(url).searchParams.get("v"),name])} scope={scope} entries={ids.map(entry)} title="星/空"/>
createRoot(document.getElementById('root')).render(<><ToastRoot/><ExtensionInstall/><section id="one">{ui([101])}</section><section id="season">{ui([101,102])}</section><section id="cancel">{ui([103,104])}</section><section id="empty">{ui([105,106])}</section></>)
`,
    resolveDir: web,
    loader: 'tsx',
  },
  jsx: 'automatic',
  bundle: true,
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text
;(async () => {
  const requests = [], media = []
  const { execFileSync } = require('node:child_process')
  const key = path.join(dir, '_key.pem'),
    cert = path.join(dir, '_cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  )
  const tls = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) }
  fs.unlinkSync(key)
  fs.unlinkSync(cert)
  // 扩展创建的标签首个请求不一定经过 Playwright 的 route，整个测试浏览器仅指向本地夹具
  const server = require('node:https').createServer(tls, (req, res) => {
    const url = new URL(req.url, 'https://' + req.headers.host)
    const respond = (body) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(body)
    }
    if (url.origin === origin && url.pathname === '/episode-download.html') return respond(fs.readFileSync(path.join(web, 'dist/episode-download.html')))
    if (url.origin === origin && url.pathname === '/')
      return respond('<!DOCTYPE html><meta charset="utf-8"><div id="root"></div>')
    if (url.hostname === 'vdownload-3.hembed.com') {
      media.push(url.pathname)
      return setTimeout(() => {
      res.writeHead(200, { 'Content-Disposition': 'attachment', 'Content-Type': 'video/mp4', 'Access-Control-Allow-Origin': '*' })
      res.end('fixture video')
      }, media.length === 2 ? 8500 : 300)
    }
    if (url.origin !== 'https://hanime1.me' || url.pathname !== '/download') return res.writeHead(404).end()
    const id = url.searchParams.get('v')
    requests.push(id)
    if (id === '105') return respond('未提供下载')
    const row = (file, height, host = 'vdownload-3.hembed.com', attrs = '') =>
      '<tr><td>' +
      height +
      'P</td><td><button ' +
      attrs +
      ' data-url="https://' +
      host +
      '/' +
      file +
      '-' +
      height +
      'p.mp4?secure=test,2100000000">MP4</button></td></tr>'
    return respond(
      '<table>' +
        row(id, 480) +
        row(id + '-sc', 720) +
        row('999', 2160) +
        row(id, 1440, 'vdownload.hembed.com.evil.invalid') +
        row(id, 1080, 'vdownload.hembed.com', 'disabled') +
        '</table>',
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  server.unref()
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    ignoreDefaultArgs: ['--disable-popup-blocking'],
    headless: true,
    args: [
      '--no-proxy-server',
      '--host-resolver-rules=MAP * 127.0.0.1:' + server.address().port,
      '--ignore-certificate-errors',
      '--disable-extensions-except=' + dir,
      '--load-extension=' + dir,
    ],
  })
  try {
    const worker = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker', { timeout: 10000 }))
    assert.equal(worker.url(), 'chrome-extension://pekfpndmbjdgedhdlekedlfjilmgjake/worker.js')
    assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().permissions.includes('downloads')), false)
    const actions = []
    await ctx.exposeBinding('recordClick', ({ page }, name, title) => actions.push({ page, name, title }))
    await ctx.addInitScript(() => document.addEventListener('click', e => {
      if (e.target instanceof HTMLAnchorElement) window.recordClick(e.target.download, document.title)
    }))
    const downloads = []
    ctx.on('page', tab => tab.on('download', d => downloads.push(d)))
    const page = await ctx.newPage()
    page.setDefaultTimeout(18000)
    page.on('pageerror', (e) => console.error(e.message))
    await page.goto(origin)
    await page.evaluate(() => {
      window.names = []
      window.copied = ''
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text) => (window.copied = text) },
      })
    })
    await page.addScriptTag({ content: app })
    const click = (id, text) =>
      page
        .locator('#' + id)
        .getByRole('button', { name: text })
        .click()
    await page.getByText('分集下载扩展 ' + JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'))).version, {exact:true}).first().waitFor()
    await click('one', '复制')
    await page.waitForFunction(() => window.copied.includes('101-sc-720p'))
    assert.deepEqual(requests, ['101'])
    console.log('PASS actual MV3 port + React single copy, numbered CDN, sc, rejects disabled/other ID/host')
    await click('season', '复制整季')
    await page.waitForFunction(() => window.copied.includes('102-sc-720p'))
    assert.deepEqual(requests, ['101', '102'])
    assert.equal((await page.evaluate(() => window.copied)).split('\n').length, 2)
    console.log('PASS season copy, cache reuse')
    assert.deepEqual(media, [])
    assert.deepEqual(await page.locator('#one button').allTextContents(), ['下载', '复制'])
    assert.deepEqual(await page.locator('#season button').allTextContents(), ['下载整季', '复制整季'])
    await worker.evaluate(() => { nextAt = 0 })
    await click('one', '下载')
    await page.waitForTimeout(1500)
    assert.deepEqual(media, ['/101-sc-720p.mp4'])
    await worker.evaluate(() => { nextAt = 0 })
    await click('season', '下载整季')
    await page.waitForTimeout(10500)
    assert.deepEqual(media, ['/101-sc-720p.mp4', '/101-sc-720p.mp4', '/102-sc-720p.mp4'])
    assert.deepEqual(actions.map(a => a.name), ['101-sc-720p.mp4','101-sc-720p.mp4','102-sc-720p.mp4'])
    assert.equal(new Set(actions.map(a => a.page)).size, 3)
    const names = ['101','101','102'].map(id => [id, id + '-sc-720p.mp4'])
    assert.deepEqual(await page.evaluate(() => window.names), [...names, ...names])
    for (const action of actions) assert.equal(action.title + '.mp4', action.name)
    assert.deepEqual(actions.map(a => a.page.url()), ['101','101','102'].map(id => 'https://hanime1.me/download?v=' + id))
    assert.deepEqual(requests.splice(2), ['101','101','102'])
    assert.equal(downloads.length, 3)
    for (const download of downloads) {
      const file = await download.path()
      assert.equal(fs.readFileSync(file, 'utf8'), 'fixture video')
    }
    console.log('PASS two actions, single and season ordinary downloads, copy did not download, no downloads API')
    const originalNow = await worker.evaluate(() => Date.now())
    await worker.evaluate(now => { Date.now = () => now + 6 * 60 * 1000 }, originalNow)
    await page.reload()
    await page.evaluate(() => {
      window.names = []
      window.copied = ''
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text } } })
    })
    await page.addScriptTag({ content: app })
    await click('one', '复制')
    await page.waitForFunction(() => window.copied.includes('101-sc-720p'))
    assert.deepEqual(requests, ['101', '102'], '刷新且超过五分钟后应命中有效签名')
    console.log('PASS refresh after six minutes did not reopen source')
    await worker.evaluate(() => { Date.now = () => 2099999999000 })
    await page.evaluate(() => { window.copied = '' })
    await click('one', '复制')
    await page.waitForFunction(() => window.copied.includes('101-sc-720p'))
    assert.deepEqual(requests, ['101', '102'])
    console.log('PASS cache valid one second before expiry')
    await worker.evaluate(() => { Date.now = () => 2100000000000 })
    await page.evaluate(() => { window.copied = '' })
    await click('one', '复制')
    await page.getByText(/未找到可用的 MP4/).waitFor()
    assert.deepEqual(requests, ['101', '102', '101'])
    console.log('PASS expired signature caused exactly one fresh lookup')
    await worker.evaluate(now => { Date.now = () => now }, originalNow)
    await page.getByText(/未找到可用的 MP4/).waitFor({state: 'hidden'})
    await worker.evaluate(() => { nextAt = Date.now() + 1500 })
    await click('cancel', '下载整季')
    await click('cancel', /取消/)
    await click('empty', '复制整季')
    await page.getByText(/未找到可用的 MP4/).waitFor()
    assert.deepEqual(requests, ['101', '102', '101', '105'])
    console.log('PASS cancellation and stop on missing download table')
  } finally {
    await ctx.close()
    server.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
