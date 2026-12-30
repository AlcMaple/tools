import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'

export async function checkAuditBrowser(origin: string, minute: number): Promise<void> {
  const browser = await puppeteer.launch({ executablePath: process.env.ADMIN_AUDIT_CHROME, headless: true, args: ['--disable-background-networking'] })
  try {
    const page = await browser.newPage()
    await page.setRequestInterception(true)
    page.on('request', request => {
      const url = new URL(request.url())
      void (url.origin === origin || ['data:', 'blob:'].includes(url.protocol) ? request.continue() : request.abort())
    })
    const open = async (account: 'alice' | 'empty') => {
      await page.goto(origin + '/__agent-test/login/' + account)
      await page.goto(origin + '/#/settings/admins')
      await page.waitForSelector('.pocket[data-mod="ai"]')
    }
    await page.emulateTimezone('Asia/Taipei')
    await page.setViewport({ width: 1150, height: 900 })
    await open('empty')
    assert.equal(await page.$('[data-mod="admins"]'), null)
    await open('alice')
    await page.locator('::-p-aria(操作日志)').click()
    await page.waitForFunction(() => document.querySelectorAll('.admin-audit-list li').length === 40)
    await page.locator('::-p-aria(下一页)').click()
    await page.waitForFunction(() => document.querySelector('nav[aria-label="日志翻页"]')?.textContent?.includes('第 2 页'))
    await page.locator('.admin-audit .dd-trigger').click()
    await page.locator('button.dd-item::-p-text(更新封面)').click()
    await page.locator('.admin-audit input[type="search"]').fill('Ui_BoB')
    const day = new Date(minute + 8 * 3600000).toISOString().slice(0, 10)
    const selectTime = async (label: '开始时间' | '结束时间', value: string) => {
      await page.locator(`.admin-audit button[aria-label^="${label}"]`).click()
      await page.locator(`.audit-days button[aria-label="${day}"]`).click()
      await page.locator('.audit-time button[aria-label^="选择小时"]').click()
      await page.locator('.audit-time-grid button[aria-label="14小时"]').click()
      await page.locator(`.audit-time-grid button[aria-label="${value}分钟"]`).click()
      await page.locator('.audit-calendar button::-p-text(确定)').click()
      await page.waitForSelector('.audit-calendar', { hidden: true })
    }
    await selectTime('开始时间', '30')
    await selectTime('结束时间', '30')
    const requested = page.waitForRequest(r => new URL(r.url()).pathname === '/api/auth/admins/logs' && new URL(r.url()).searchParams.has('from'))
    await page.locator('.admin-audit button[type="submit"]').click()
    const query = new URL((await requested).url()).searchParams
    assert.deepEqual([query.get('from'), query.get('to'), query.get('action'), query.get('q'), query.has('before')], [String(minute), String(minute), 'cover.update', 'Ui_BoB', false])
    await page.waitForFunction(() => document.querySelectorAll('.admin-audit-list li').length === 1 && document.querySelector('.admin-audit-list')?.textContent?.includes('纸上月'))
    const text = await page.$eval('.admin-audit-list', e => e.textContent)
    assert.match(text ?? '', /14:30:59/); assert.match(text ?? '', /ui_bob/)
    if (process.env.ADMIN_AUDIT_SCREENSHOT) {
      const panel = await page.$('[data-mod="admins"]')
      await panel!.screenshot({ path: process.env.ADMIN_AUDIT_SCREENSHOT as `${string}.png` })
    }
    await page.setViewport({ width: 360, height: 780, isMobile: true, hasTouch: true })
    await page.locator('::-p-aria(操作日志)').click()
    await page.waitForSelector('.admin-audit-list li')
    const fits = await page.$eval('.admin-audit', e => Array.from(e.querySelectorAll('input,button,li')).every(n => n.getBoundingClientRect().right <= document.documentElement.clientWidth))
    assert(fits, 'narrow screen overflows')
    await selectTime('开始时间', '30')
    await selectTime('结束时间', '29')
    await page.locator('.admin-audit button[type="submit"]').click()
    await page.waitForFunction(() => document.querySelector('.admin-audit-validation')?.textContent?.includes('开始时间晚于结束时间'))
    await page.locator('::-p-aria(重置筛选)').click()
    await page.waitForFunction(() => document.querySelectorAll('.admin-audit-list li').length === 40)
    console.log('PASS real browser: admin-only entry, paging, type + keyword + local minute, range validation, reset and 360px layout')
  } finally { await browser.close() }
}
