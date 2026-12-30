import assert from 'node:assert/strict'
import { isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import puppeteer from 'puppeteer-core'
import type { createAgentUiFixture } from '../agent-ui-fixture'

type Fixture = Awaited<ReturnType<typeof createAgentUiFixture>>

async function seed(fixture: Fixture) {
  const { recordFailure, recordFollowup } = await import('../../server/backfill-diagnostics')
  const { tally } = await import('../../server/operation-history')
  const index = new Database(join(process.env.DATA_DIR!, 'bgm_index.db'))
  index.exec(`CREATE TABLE anime (bgm_id INTEGER PRIMARY KEY, name TEXT, name_cn TEXT, date TEXT, score REAL, nsfw INTEGER);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO anime VALUES (301,'','云上邮局','',9,0),(302,'','海边的星期天','',8,0),(303,'','夏日列车','',7,0),
      (304,'','雨季过后','',6,0),(305,'','春风抵达之前','',5,0),(306,'','夜航日记','',4,0),
      (307,'','管理员已换图','',3,0)`)
  index.close()
  fixture.db.exec(`UPDATE tracks SET extra='{"detailChecked":true}';
    INSERT INTO catalog_override(bgm_id,cover_url,updated_at) VALUES(307,'https://example.test/manual.jpg',1)`)
  const gap = fixture.db.prepare("INSERT INTO tracks(user_id,bgm_id,title) VALUES(?,306,'PRIVATE_TITLE')").run(fixture.alice)
  const now = Date.now
  const warn = console.warn
  const day = 86400000
  const base = now()
  try {
    console.warn = () => {}
    for (const id of [304,305,303,302,301]) {
      const target = { source:'catalog' as const, bgmId:id }
      const at = base - (id === 301 || id === 302 ? 0 : 8*day) - (id-300)*180000
      Date.now = () => at
      const error = id === 301 || id === 303 ? new DOMException('PRIVATE_EXCEPTION', 'TimeoutError') :
        new Error('upstream HTTP ' + (id === 302 ? 503 : 404))
      recordFailure(target,id === 301 ? 'subject' : 'image',error,at-(id === 301 ? 10035 : id === 303 ? 15013 : 234),
        {kept:id === 302, eligibleAt: at+(id === 302 ? 30 : 7)*day})
      if (id > 302) {
        Date.now = () => at+8*day
        recordFollowup(target,id === 304 ? 'none' : 'cover')
        if (id !== 304) tally('covers',{added:true})
      }
      fixture.db.prepare('INSERT INTO anime_cover(bgm_id,status,checked_at) VALUES(?,?,?)')
        .run(id,id === 301 ? 'error' : id === 304 ? 'none' : 'ok',Date.now())
    }
    Date.now = () => base-130000
    recordFailure({source:'catalog',bgmId:307},'subject',new Error('HTTP 502'),Date.now()-1500,{eligibleAt:base+7*day})
    tally('metadata',{failure:'timeout'},base-2*day)
    Date.now = () => base-120000
    recordFailure({source:'detail',bgmId:306,trackId:Number(gap.lastInsertRowid)},'subject',new DOMException('PRIVATE_DETAIL','TimeoutError'),Date.now()-10020)
    Date.now = () => base-60000
    recordFailure({source:'import',bgmId:78888,trackId:654321},'subject',new Error('HTTP 403 for https://private.example/PRIVATE'),Date.now()-156)
    Date.now = () => base-20000
    recordFollowup({source:'import',bgmId:78888,trackId:654321},'tags')
    tally('metadata',{added:true,tags:true})
  } finally {
    Date.now = now
    console.warn = warn
  }
}

export async function checkOperationsBrowser(fixture: Fixture, executablePath: string) {
  await seed(fixture)
  const origin = fixture.browserOrigin
  const browser = await puppeteer.launch({executablePath,headless:true})
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(String(error)))
    await page.setRequestInterception(true)
    page.on('request', r => void (new URL(r.url()).origin === origin || /^(data|blob):/.test(r.url()) ? r.continue() : r.abort()))
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator,'clipboard',{ value:{async writeText(value:string) {
        if (sessionStorage.getItem('denyCopy')) throw new Error('CLIPBOARD_DENIED')
        sessionStorage.setItem('summary',value)
      }}})
    })
    await page.emulateTimezone('America/Los_Angeles')
    await page.goto(origin+'/__agent-test/login/alice')
    await page.goto(origin+'/#/settings/admins')
    await page.waitForSelector('.admin-tabs')
    await page.locator('::-p-aria(后台任务)').click()
    await page.waitForSelector('.ops-tasks')
    const covers = '.ops-item[data-task="番库封面补全"]', metadata = '.ops-item[data-task="追番资料补全"]'
    for (const selector of [covers,metadata]) {
      await page.locator(selector+' > summary').click()
      await page.waitForSelector(selector+'[open] .ops-issues li')
    }
    const times = await page.$$eval('.ops-item',items=>items.map(el=>Number(el.getAttribute('data-recent'))))
    assert.deepEqual(times,[...times].sort((a,b)=>b-a))
    await page.locator(metadata+' .ops-gaps button').click()
    await page.waitForSelector(metadata+' .ops-gaps li')
    assert.match(await page.$eval(metadata+' .ops-gaps',node=>node.textContent!),/夜航日记.*补全此条.*有失败明细.*标签/)
    assert(times[0]>0 && times.at(-1)===0)
    assert.equal(await page.$$eval('.ops-tasks > details', items => items.length),6)
    assert.equal(await page.$$eval(covers+' .ops-issues li', items => items.length),4)
    assert.match(await page.$eval(covers+' .ops-counts', node=>node.textContent!),/1 组已跳过/)
    assert.match(await page.$eval(covers+' .ops-issues', node=>node.textContent!),/管理员已换图.*使用管理员封面，跳过自动补全/)
    for (const width of [320,375,402,768,1280]) {
      await page.setViewport({width,height:1000})
      await new Promise(resolve=>setTimeout(resolve,200))
      const layout = await page.evaluate(()=>{
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.admin-tabs > button')]
        const details = [...document.querySelectorAll<HTMLElement>('.ops-item[open], .ops-subject, .ops-heading, .ops-issues li')]
        return {
          rows:new Set(buttons.map(b=>b.offsetTop)).size,
          overflow: [...buttons,...details].some(b=>b.scrollWidth>b.clientWidth+1) || document.documentElement.scrollWidth>innerWidth,
          count:buttons.length,
        }
      })
      console.log(width,layout)
      assert.equal(layout.count,7)
      assert.equal(layout.overflow,false)
      if (width <= 402) assert.equal(layout.rows,width === 320 ? 3 : 2)
      const dir = process.env.OPS_PREVIEW
      if (dir && [320,402,1280].includes(width)) {
        for (const [name,sel] of [['covers',covers],['metadata',metadata]]) {
          await page.$eval(sel,element=>window.scrollBy({top:element.getBoundingClientRect().top-85,behavior:'instant'}))
          await new Promise(resolve=>setTimeout(resolve,150))
          await page.screenshot({path:join(isAbsolute(dir) ? dir : tmpdir(),name+'-'+width+'.png') as `${string}.png`})
          if (width === 1280) {
            const card = await page.$(sel)
            await card!.screenshot({path:join(isAbsolute(dir) ? dir : tmpdir(),name+'-card.png') as `${string}.png`})
          }
        }
      }
    }
    await page.locator(covers+' .ops-more').click()
    assert.equal(await page.$$eval(covers+' .ops-issues li', items => items.length),6)
    await page.locator(covers+' .ops-find').fill('503')
    await page.waitForFunction(sel => document.querySelectorAll(sel+' .ops-issues li').length===1,{},covers)
    assert.match(await page.$eval(covers+' .ops-issues', node=>node.textContent!),/海边的星期天.*HTTP 503.*已保留原封面/)
    assert.deepEqual(errors, [])
    assert(await page.evaluate(()=>Object.hasOwn(navigator, "clipboard")))
    const copy = async (sel:string) => {
      await page.evaluate(() => sessionStorage.removeItem('summary'))
      await page.locator(sel+' .ops-copy button').click()
      await page.waitForFunction(()=>sessionStorage.getItem('summary'))
      return page.evaluate(()=>sessionStorage.getItem('summary')!)
    }
    const all = await copy(covers)
    for (const keyword of ['北京时间','云上邮局','BGM #301','TIMEOUT','api.bgm.tv/v0/subjects/301','10035 ms','已保留原封面','HTTP 503','已取得并保存封面','复查无图','春风抵达之前','按日汇总']) assert(all.includes(keyword),keyword)
    assert.equal(all.match(/BGM #/g)?.length,6)
    assert.match(all,/BGM #307 · 已跳过[^]*?使用管理员封面，跳过自动补全/)
    assert(!all.includes('example.test'))
    const detail = await copy(metadata)
    for (const keyword of ['当前缺项不一定是当时失败的条目','请求超时','夜航日记','追番详情','导入后补标签','HTTP 403','BGM #78888','已写入标签','服务重启后按需补全']) assert(detail.includes(keyword),keyword)
    assert.doesNotMatch(all+detail,/PRIVATE|123456|654321|private\.example|ui_alice|trackId/)
    console.log('PASS: 筛选不截断复制，覆盖折叠、未显示的明细和后续结果；下方是隔离样例的复制原文\n'+all+'\n'+detail)
    await page.evaluate(()=>sessionStorage.setItem('denyCopy','1'))
    await page.locator(metadata+' .ops-copy button').click()
    await page.waitForSelector(metadata+' textarea')
    assert.equal(await page.$eval(metadata+' textarea',el=>(el as HTMLTextAreaElement).value),detail)
    await page.locator(covers+' .ops-days summary').click()
    await page.waitForSelector(covers+' .ops-days[open] p')
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/auth/admins/operations')),page.locator('section[aria-label="后台任务"] .spread button').click()])
    await page.waitForSelector(covers+'[open] .ops-issues li')
    await page.locator('.ops-item[data-task="当季周历"] > summary').click()
    await page.waitForSelector('.ops-item[data-task="当季周历"][open] .ops-detail button')
    await page.locator('::-p-aria(操作日志)').click()
    await page.waitForSelector('.admin-audit')
    assert.deepEqual(errors,[])
    assert.equal(fixture.metrics.externalRequests,0)
    console.log('PASS: 复制被拒可手动选取，刷新保留展开状态，其他任务与管理入口正常，未回源')
  } finally { await browser.close() }
}
