import assert from 'node:assert/strict'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'

export async function checkCoverUI(origin: string, out: string, sample: string, checkCancel: () => void, removeFile: () => Promise<void>) {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    let writes = 0
    page.on('pageerror', e => errors.push(String(e)))
    await page.setRequestInterception(true)
    page.on('request', req => {
      if (req.url() === origin + '/api/auth/admins/covers/resolve') writes++
      void (req.url().startsWith(origin + '/') || /^(blob|data):/.test(req.url()) ? req.continue() : req.abort())
    })
    page.on('response', res => {
      if (res.url().includes('/admins/covers') && !res.ok()) errors.push(res.status() + ' ' + res.url())
    })
    page.setDefaultTimeout(9000)
    const capture = async (selector: string, name: string) => {
      const el = await page.waitForSelector(selector, { visible: true })
      assert(el)
      await el.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await page.evaluate(async () => { await document.fonts.ready })
      await el.evaluate(async node => {
        await Promise.allSettled(node.getAnimations({ subtree: true }).filter(a =>
          a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished))
      })
      assert(await el.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
      const overflow = await page.$$eval('.cm, .cm-card, .cm-buttons, .cm-actions, .cm-meta, .cm-pick', nodes =>
        nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className))
      assert.deepEqual(overflow, [])
      await el.screenshot({ path: join(out, name + '.png') as `${string}.png` })
    }
    const openSingle = async () => {
      await page.waitForSelector('.cm-health .cm-alert + .cm-refresh:not(:disabled)')
      await page.click('.cm-health .cm-alert')
      await page.waitForSelector('.cm-card .cm-alert')
      await page.click('.cm-card')
      await page.waitForSelector('.cm-actions button:not(:disabled)')
    }
    const waitClean = async () => {
      await page.waitForFunction(() => !!document.querySelector('.cm-health .cm-ok') &&
        !!document.querySelector('.cm-last') && document.querySelector('.cm')?.textContent?.includes('没有匹配记录'))
      assert.deepEqual(errors, [])
    }
    const confirm = async () => {
      await page.waitForSelector('dialog[open][role=alertdialog]')
      await page.click('dialog[open] .dlg-actions button:last-child')
      await waitClean()
    }

    await page.goto(origin + '/__agent-test/login/alice')
    await page.goto(origin + '/#/settings/admins')
    await page.waitForSelector('.admin-settings .admin-tabs')
    await page.waitForSelector('.sp', { hidden: true })
    await page.click('::-p-text(封面管理)')
    await openSingle()
    const cardText = await page.$eval('.cm-card', node => node.textContent ?? '')
    assert.match(cardText, /原图\s*JPEG/)
    assert.match(cardText, /记录\s*PNG/)
    for (const width of [1280,390,320]) {
      await page.setViewport({width,height:950,deviceScaleFactor:1})
      await capture('.cm article','case-' + width)
      const bounds = await page.$$eval('.cm-buttons button', buttons => buttons.map(b => {
        const rect=b.getBoundingClientRect()
        return [rect.width, rect.height, b.parentElement!.clientWidth]
      }))
      assert(bounds.length >= 3 && bounds.every(([w,h,parent]) => w < parent && h >= 40))
    }
    await page.click('[data-action=format]')
    const dialog = await page.waitForSelector('dialog[open][role=alertdialog]')
    assert.match(await dialog!.evaluate(el => el.textContent), /145830.*全站封面[\s\S]*PNG.*JPEG/)
    await capture('dialog[open]', 'case-confirm')
    await page.keyboard.press('Escape')
    await page.waitForSelector('dialog[open]', {hidden:true})
    assert.equal(writes,0)
    checkCancel()
    await page.click('[data-action=format]')
    await confirm()
    assert.equal(writes,1)
    await capture('.cm', 'case-checked')
    await page.click('.cm-last')
    await page.waitForFunction(() => document.querySelector('.cm-card')?.textContent?.includes('正常'))
    assert.equal(await page.$('.cm-card .cm-alert'), null)
    await page.click('.cm-card')
    await page.waitForSelector('.cm-event')
    assert.match(await page.$eval('.cm-event', el => el.textContent), /修正封面格式：PNG → JPEG/)
    await capture('.cm article', 'case-resolved')
    await removeFile()
    await page.click('.cm-refresh')
    await openSingle()
    assert.equal(await page.$('[data-action=format]'),null)
    await capture('.cm article','case-missing')
    const input = await page.$('input[aria-label="选择封面图片"]')
    assert(input)
    await input.uploadFile(sample)
    await page.waitForSelector('.cm-pick .cm-main:not(:disabled)')
    await capture('.cm article','case-upload')
    await page.click('.cm-pick .cm-main')
    await confirm()
    assert.equal(writes,2)
    assert.deepEqual(errors,[])
    console.log('PASS desktop and 390/320 px: compare, cancel, confirm, automatic recheck, real browser multipart upload')
    await page.click('::-p-text(操作日志)')
    await page.waitForSelector('.admin-audit-list li')
    await page.click('.admin-audit [aria-label="操作类型"] .dd-trigger')
    await page.locator('button.dd-item::-p-text(处理封面)').click()
    await page.type('.admin-audit input[type=search]', '145830')
    await page.click('.admin-audit button[type=submit]')
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll('.admin-audit-list li')]
      return rows.length > 0 && rows.every(row => row.textContent?.includes('处理封面') && row.textContent.includes('#145830')) &&
        rows.some(row => row.textContent?.includes('修正封面格式：PNG → JPEG'))
    })
    await page.waitForSelector('#toast-root', { hidden: true })
    await capture('.admin-audit-list','case-audit')
    console.log('PASS filtered admin log identifies the actor, cover and before/after formats')
    await page.click('::-p-text(封面管理)')
    await page.locator('.cm-notes summary').click()
    await page.locator('button.cm-link::-p-text(历史外链)').click()
    await page.locator('.cm-card').click()
    await page.waitForSelector('[data-action=import]')
    const legacy = await page.$eval('.cm article:has(.cm-actions)', el => el.textContent ?? '')
    assert(legacy.includes('8.8.8.8') && !legacy.includes('private=hidden'))
    await capture('.cm article:has(.cm-actions)', 'case-legacy')
    await page.click('[data-action=import]')
    await page.waitForSelector('dialog[open][role=alertdialog]')
    await page.keyboard.press('Escape')
    await page.locator('.cm-ledger button::-p-text(个人封面)').click()
    await page.locator('.cm-card::-p-text(ui_bob)').click()
    await page.waitForSelector('[data-action=reset]')
    await page.click('[data-action=reset]')
    await page.waitForSelector('dialog[open][role=alertdialog]')
    const warning = await page.$eval('dialog[open]', el => el.textContent ?? '')
    assert.match(warning, /ui_bob.*个人封面[\s\S]*不影响其他用户/)
    await capture('dialog[open]', 'case-personal')
    await page.keyboard.press('Escape')
    assert.equal(writes,2)
    assert.deepEqual(errors,[])
    console.log('PASS legacy link review, private scope confirmation and cancellation without new writes')
  } finally {
    await browser.close()
  }
}
