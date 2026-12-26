import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'

export async function checkOperationsBrowser(origin:string, executablePath:string) {
  const browser = await puppeteer.launch({executablePath,headless:true})
  try {
    const page = await browser.newPage()
    await page.setRequestInterception(true)
    page.on('request', r => void (new URL(r.url()).origin === origin || /^(data|blob):/.test(r.url()) ? r.continue() : r.abort()))
    await page.goto(origin+'/__agent-test/login/alice')
    await page.goto(origin+'/#/settings/admins')
    await page.waitForSelector('.admin-tabs')
    await page.locator('::-p-aria(后台任务)').click()
    await page.waitForSelector('.ops-tasks')
    for (const width of [320,375,402,768,1280]) {
      await page.setViewport({width,height:900})
      await new Promise(resolve=>setTimeout(resolve,250))
      const layout = await page.evaluate(()=>{
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.admin-tabs > button')]
        return {
          rows:new Set(buttons.map(b=>b.offsetTop)).size,
          overflow: buttons.some(b=>b.scrollWidth>b.clientWidth) || document.documentElement.scrollWidth>innerWidth,
          count:buttons.length,
        }
      })
      console.log(width,layout)
      if (process.env.OPS_PREVIEW && (width === 402 || width === 1280)) {
        await page.evaluate(()=>window.scrollBy(0,(document.querySelector('.admin-tabs')?.getBoundingClientRect().top ?? 0)-150))
        await page.screenshot({path:width === 402 ? '/tmp/ops-mobile.png' : '/tmp/ops-wide.png'})
      }
      assert.equal(layout.count,6)
      assert.equal(layout.overflow,false)
      if (width <= 402) assert.equal(layout.rows,2)
    }
    await page.locator('.ops-item:first-child summary').click()
    await page.waitForSelector('.ops-item[open] .ops-detail button')
    await page.locator('::-p-aria(操作日志)').click()
    await page.waitForSelector('.admin-audit')
  } finally { await browser.close() }
}
