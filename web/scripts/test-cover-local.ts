import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import puppeteer from 'puppeteer-core'
import sharp from 'sharp'
import { createAgentUiFixture } from './agent-ui-fixture'

const path = '/pic/cover/l/1c/9b/537738_0zLU6.jpg'
const sized = '/r/400' + path
const source = 'https://lain.bgm.tv' + path
const file = (key: string, ext: string) => 'data/bgm-cover-cache/' + createHash('sha1').update(key).digest('hex') + ext
const jpg = await sharp('public/assets/sagiri-avatar.webp').resize(720).jpeg({ quality: 95 }).toBuffer()
const webp = await sharp(jpg).resize(360).webp().toBuffer()
process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
let calls = 0
const blocked = globalThis.fetch
globalThis.fetch = async (input, init) => {
  if (String(input).startsWith('https://lain.bgm.tv/')) {
    calls++
    await delay(250)
    throw new DOMException('fixture timeout', 'TimeoutError')
  }
  return blocked(input, init)
}
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
try {
  fixture.db.exec(`UPDATE tracks SET extra='{"detailChecked":true}'`)
  fixture.db.prepare("UPDATE tracks SET bgm_id=537738, title='某暗部的少女共栖',title_cn='某暗部的少女共栖',cover=?,bgm_tags='[\"样本\"]',aliases='[\"样本\"]',air_date='2026-10-09',score=8 WHERE bgm_id=101").run(source)
  writeFileSync(file(sized, '.w360.webp'), webp)
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const responses: string[] = []
  page.on('response', r => {
    if (r.url().includes('/api/cover/')) responses.push([r.status(),r.url(),r.headers()['x-cover-cache'],r.headers()['x-cover-source']].join(' '))
  })
  await page.goto(fixture.origin + '/__agent-test/login/empty')
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
    if (!navigator.serviceWorker.controller) await new Promise(r => navigator.serviceWorker.addEventListener("controllerchange", r, { once: true }))
    await Promise.all((await caches.keys()).map(k => caches.delete(k)))
  })
  const session = await page.createCDPSession()
  await session.send('Network.clearBrowserCache')
  await delay(350)
  calls = 0
  responses.length = 0
  await page.evaluateOnNewDocument(() => {
    for (const type of ['load','error']) document.addEventListener(type, e => {
      if (e.target instanceof HTMLImageElement && e.target.matches('.trk-cover img,.dlg-cover-btn img')) {
        performance.mark('cover-' + type)
      }
    },true)
  })
  await page.goto(fixture.origin + '/__agent-test/login/alice')
  await page.waitForSelector('.trk-cover')
  await page.type('[placeholder="番名或别名"]','暗部')
  await page.waitForFunction(() => document.querySelectorAll('.trk-cover').length === 1)
  await page.click('.trk-cover')
  await page.click('.dlg-cover-btn')
  await page.waitForFunction(() => performance.getEntriesByType('mark').filter(e => e.name.startsWith('cover-')).length >= 2)
  const result = await page.evaluate(() => ({
    url: document.querySelector<HTMLInputElement>('.dlg-cover-pop input')?.value,
    widths: ['.trk-cover img','.dlg-cover-btn img'].map(s => document.querySelector<HTMLImageElement>(s)?.naturalWidth),
    events: performance.getEntriesByType('mark').filter(e=>e.name.startsWith('cover-')).map(e=>[e.name,Math.round(e.startTime)]),
    resources: performance.getEntriesByType('resource').filter(e => e.name.includes('/api/cover/')).map(e => [Math.round(e.duration),(e as PerformanceResourceTiming).encodedBodySize]),
  }))
  console.log(JSON.stringify({ calls, responses, result, jpg: jpg.length, webp: webp.length }))
  assert.equal(responses.length, 1)
  assert.match(responses[0], /  disk-webp$/)
  assert.equal(calls, 0)
  assert.deepEqual(result.widths,[360,360])
  assert.equal(result.url,fixture.origin + '/api/cover' + sized)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.dlg-cover-pop',{hidden:true})
  assert.deepEqual(fixture.db.prepare('SELECT cover FROM tracks WHERE bgm_id=537738').get(),{cover:source})
  await page.waitForFunction(async url => !!await caches.match(url, { ignoreVary: true }), {}, result.url)
  await session.send('Network.clearBrowserCache')
  await page.reload()
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.trk-cover img')?.naturalWidth === 360)
  const sw = await page.evaluate(async url => (await fetch(url!,{ headers:{Accept:'image/webp'} })).headers.get('X-Cover-Cache'), result.url)
  assert.equal(sw, 'hit')
  await page.evaluate(() => { location.hash = '#/settings' })
  await page.waitForSelector('.trk-cover', { hidden: true })
  await page.evaluate(() => { location.hash = '#/tracks' })
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.trk-cover img')?.naturalWidth === 360)
  assert.equal(calls, 0)
  console.log('PASS refresh + route return', responses)
  await page.evaluate(async url => {
    const cache = await caches.open('mt-bgm-cover-v2')
    await cache.put(url!,new Response('damaged',{headers:{'Content-Type':'image/webp'}}))
  }, result.url)
  await session.send('Network.clearBrowserCache')
  await page.reload()
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.trk-cover img')?.naturalWidth === 360)
  assert.equal(calls,0)
  console.log('PASS damaged SW repaired from disk')
  await page.click('.trk-cover:has(img)')
  await page.click('.dlg-cover-btn')
  const replace = async (url: string) => {
    const input = '.dlg-cover-pop input:not([type])'
    await page.$eval(input, el => (el as HTMLInputElement).select())
    await page.keyboard.type(url)
    assert.equal(await page.$eval(input, el => (el as HTMLInputElement).value),url)
    await page.keyboard.press('Enter')
    await page.waitForSelector('dialog .btn-primary')
    await page.click('dialog .btn-primary')
  }
  const missing = source.replace('0zLU6','missing')
  await replace(missing)
  await page.waitForFunction(() => document.body.innerText.includes('已保留原封面'))
  assert.equal(calls,1)
  assert.deepEqual(fixture.db.prepare('SELECT cover FROM tracks WHERE bgm_id=537738').get(),{cover:source})
  const next = source.replace('0zLU6','new')
  writeFileSync(file(sized.replace('0zLU6','new'), '.w360.webp'), await sharp(jpg).resize(300).webp().toBuffer())
  const saved = page.waitForResponse(r => r.url().endsWith('/api/tracks/537738') && r.request().method() === 'PUT')
  await replace(next)
  assert.equal((await saved).status(),200)
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.dlg-cover-btn img')?.naturalWidth === 300)
  assert.deepEqual(fixture.db.prepare('SELECT cover FROM tracks WHERE bgm_id=537738').get(),{cover:next})
  assert.equal(calls,1)
  fixture.db.prepare('UPDATE tracks SET cover=? WHERE bgm_id=104').run(missing)
  await page.goto(fixture.origin + '/__agent-test/login/bob')
  await page.waitForSelector('.trk-cover .cover-ph')
  assert.equal(await page.$('.trk-cover img'),null)
  assert.equal(calls,2)
  console.log('PASS failed replacement preserved, changed link, other account without image: placeholder')
} finally {
  await browser.close()
  await fixture.close()
}
