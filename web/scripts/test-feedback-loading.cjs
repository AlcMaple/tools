const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const puppeteer = require('puppeteer-core')

async function check(browser, failure, width) {
  const page = await browser.newPage()
  const errors = []
  const chunks = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(6000)
  await page.setViewport({ width, height: 844 })
  await page.setRequestInterception(true)
  page.on('request', request => {
    const url = new URL(request.url())
    const file = url.pathname
    if (url.origin !== 'http://localhost') return request.abort()
    if (file.startsWith('/api/')) {
      const user = { id: 1, username: 'test', createdAt: '2026-01-01', bgmUid: '', hasSecurity: true, hasPassword: true }
      const data = file === '/api/auth/me' ? user : file === '/api/feedback/context' ? { unread: 1, admin: false } : null
      return request.respond({ status: data ? 200 : 404, contentType: 'application/json', body: JSON.stringify(data ?? {}) })
    }
    const ext = path.extname(file)
    if (file.startsWith('/assets/FeedbackPanel-')) {
      chunks.push(ext)
      if (failure === ext) return request.abort()
    }
    const asset = path.join(__dirname, '../dist', file === '/' ? 'index.html' : file)
    if (!fs.existsSync(asset) || !fs.statSync(asset).isFile()) return request.abort()
    const contentType = { '.js': 'application/javascript', '.css': 'text/css' }[ext] ?? (file === '/' ? 'text/html' : 'application/octet-stream')
    return request.respond({ contentType, body: fs.readFileSync(asset) })
  })
  await page.goto('http://localhost/', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.feedback-unread')
  assert.deepEqual(chunks, [])
  const badge = await page.$eval('.feedback-unread', el => getComputedStyle(el).position)
  await page.$eval('.feedback-entry', el => el.click())
  if (failure) {
    await page.waitForFunction(() => [...document.querySelectorAll('[role=alert]')].some(el => el.textContent.includes('刷新页面')))
    const visible = await page.evaluate(() => {
      const alert = [...document.querySelectorAll('[role=alert]')].find(el => el.textContent.includes('刷新页面'))
      const rect = alert.getBoundingClientRect()
      return rect.top >= 0 && rect.bottom <= innerHeight && !!alert.closest('[role=dialog]')
    })
    console.log(width, failure, { badge, visible })
    assert(visible && chunks.includes(failure))
    await page.click('[aria-label="关闭反馈"]')
    await page.waitForSelector('[aria-label="关闭反馈"]', { hidden: true })
    await page.evaluate(() => { location.hash = '/feedback' })
    await page.waitForSelector('.sheet [role=alert] button')
  } else {
    await page.waitForSelector('.feedback-panel.dlg')
    assert(chunks.includes('.js'))
    await page.$eval('[aria-label="关闭反馈"]', el => el.click())
    await page.waitForSelector('.feedback-panel.dlg', { hidden: true })
  }
  assert.equal(badge, 'absolute')
  assert(await page.$('.sheet'))
  assert.deepEqual(errors, [])
  await page.close()
}

async function main() {
  const browser = await puppeteer.launch({ channel: 'chrome', headless: true })
  try {
    for (const width of [1470, 390]) {
      for (const failure of ['.js', '.css', null]) await check(browser, failure, width)
    }
    console.log('feedback loading PASS')
  } finally {
    await browser.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
