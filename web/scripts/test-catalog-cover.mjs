import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { build } from 'esbuild'
import puppeteer from 'puppeteer-core'

const bundle = await build({
  stdin: { contents: `
    import {createRoot} from 'react-dom/client'
    import {CatalogGrid} from './src/CatalogGrid'
    import {CatalogItems} from './src/catalogItems'
    import {CatalogCover} from './src/CatalogCover'
    const root = createRoot(document.querySelector('main'))
    window.grid = offset => root.render(<CatalogGrid key={offset} atStart stale={false}
      items={CatalogItems.from(Array.from({length:120},(_,i)=>({bgmId:i+offset,cover:'https://lain.bgm.tv/r/400/pic/cover/l/'+(i+offset)+'.png'})))}
      render={(item,defer) => <article id={'id'+item.bgmId}>{!defer && <CatalogCover role="card" scope="a" id={item.bgmId} raw={item.cover}/>}</article>}/>)
    window.show = (ids, preview, scope = 'a') => root.render(<>
      {ids.map(id => {
        const raw = id < 0 ? '/api/catalog/'+id+'/cover-file?v=1' : 'https://lain.bgm.tv/r/400/pic/cover/l/'+id+'.png'
        return <section key={id} id={'id'+id}>
          <CatalogCover raw={raw} id={id} role="card" scope={scope}/>
          {preview && <aside><CatalogCover raw={raw} id={id} role="preview" scope={scope}/></aside>}
        </section>
      })}
    </>)
  `, loader: 'tsx', resolveDir: process.cwd() },
  bundle: true, write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
})
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DA8B+MgBgAHfAD/dPQfSYAAAAASUVORK5CYII=', 'base64')
const sw = readFileSync('public/cover-cache-sw.js')
const requests = [], events = []
let interrupt
let active = 0, peak = 0
const server = createServer(async (req,res) => {
  const url = req.url
  if (url === '/') return res.end('<style>.catalog-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}article{height:180px}section{height:8px}span{display:block;height:8px}</style><main></main><script src="/bundle.js"></script>')
  if (url === '/bundle.js' || url === '/cover-cache-sw.js') {
    res.setHeader('Content-Type','text/javascript')
    return res.end(url === '/bundle.js' ? bundle.outputFiles[0].contents : sw)
  }
  if (url === '/api/catalog/performance') {
    for await (const chunk of req) events.push(JSON.parse(chunk).cover)
    return res.end()
  }
  if (url === '/api/player/client-log') { for await (const chunk of req) console.log(String(chunk)); return res.end() }
  if (!url.startsWith('/api/')) return res.end()
  const id = Number(url.match(/\/(-?\d+)(?:\.png|\/cover-file)/)[1])
  const thumb = url.includes('/r/400/')
  const repair = !!req.headers['x-cover-repair']
  requests.push({id, thumb, repair})
  const recovery = repair || (!thumb && id >= 1000)
  if (id === 7 && !interrupt) {
    interrupt = () => res.destroy()
    server.emit('delayed-cover')
    return
  }
  if (recovery) { active++; peak = Math.max(peak, active) }
  await new Promise(resolve => setTimeout(resolve, id === 12 || id === 7 ? 400 : 15))
  if (recovery) active--
  if ([401,403,429,503].includes(id)) { res.statusCode = id; return res.end() }
  res.setHeader('Content-Type','image/png')
  res.setHeader('Cache-Control',id < 0 ? 'private, no-store' : 'public, max-age=3600, immutable')
  const bad = ((id === -4 || id === -3) && requests.filter(r=>r.id===id).length <= 2) || id === 4 || (thumb && [2,3].includes(id)) || (!thumb && id === 8) || (id === 6 && !repair) || (id >= 1000 && thumb)
  res.end(bad ? 'invalid image' : png)
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const origin = 'http://127.0.0.1:' + server.address().port
let browser
try {
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:true })
  const page = await browser.newPage()
  page.setDefaultTimeout(6500)
  page.on('pageerror', error => console.error(error))
  await page.goto(origin)
  const show = (ids, preview = false, scope = 'a') => page.evaluate((...args) => window.show(...args),ids,preview,scope)
  const ready = (id, preview = false) => page.waitForFunction((id, preview) => document.querySelector('#id'+id+(preview ? ' aside img' : ' span img'))?.naturalWidth > 0,{},id,preview)
  const count = id => requests.filter(r => r.id === id)
  await show([1]); await ready(1)
  assert.deepEqual(count(1).map(r=>r.thumb),[true])
  console.log('PASS normal thumbnail only')
  await show([2]); await ready(2)
  assert.equal(count(2).filter(r=>!r.thumb).length,1)
  await show([3],true); await ready(3,true); await ready(3)
  assert.equal(count(3).filter(r=>!r.thumb).length,1)
  await show([8]); await ready(8); await show([8],true); await ready(8,true)
  console.log('PASS bidirectional fallback and preview synchronization')
  await show([4],true); await page.waitForSelector('#id4 [role=alert]')
  assert.equal(await page.$$eval('#id4 img', els=>els.length),0)
  await show([]); await page.waitForSelector('#id4',{hidden:true})
  const before = count(4).length
  await show([4],true); await page.waitForSelector('#id4 [role=alert]')
  assert.equal(count(4).length,before)
  console.log('PASS both corrupt, placeholder, remount deduplication')
  const path = id => '/api/cover/r/400/pic/cover/l/'+id+'.png'
  await page.evaluate(url => fetch(url).then(r=>r.blob()),path(6))
  await show([6]); await ready(6)
  assert.deepEqual(count(6).map(r=>r.repair),[false,true])
  await page.reload(); await show([6]); await ready(6); assert.equal(count(6).length,2)
  console.log('PASS damaged HTTP cache replaced across reload')
  await page.evaluate(async url => {
    await navigator.serviceWorker.register('/cover-cache-sw.js')
    await navigator.serviceWorker.ready
    if (!navigator.serviceWorker.controller) await new Promise(resolve=>navigator.serviceWorker.addEventListener('controllerchange',resolve,{once:true}))
    const cache = await caches.open('mt-bgm-cover-v2')
    await cache.put(url,new Response('broken',{headers:{'Content-Type':'image/png'}}))
    await cache.put('/keep',new Response('keep'))
  },path(5))
  await show([5]); await ready(5)
  await page.waitForFunction(async url => (await (await caches.match(url))?.blob())?.size > 20,{},path(5))
  assert.equal(await page.evaluate(async()=> (await caches.match('/keep')).text()),'keep')
  assert.deepEqual(count(5).map(r=>r.repair),[true])
  console.log('PASS targeted SW repair, other keys intact')
  const started = once(server, 'delayed-cover')
  await show([7])
  await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error("offline request did not start")), 6500).unref())])
  await page.setOfflineMode(true)
  interrupt()
  await page.waitForSelector('#id7 .catalog-art')
  await new Promise(resolve=>setTimeout(resolve,250))
  await page.setOfflineMode(false); await ready(7)
  assert.equal(count(7).length,2)
  console.log('PASS offline -> online once')
  await show([12]); await page.waitForSelector('#id12')
  await new Promise(resolve=>setTimeout(resolve,80))
  await show([-2],true,'b'); await ready(-2); await ready(-2,true)
  assert.equal(count(-2).length,1)
  await show([-2],false,'c'); await ready(-2)
  assert.equal(count(-2).length,2)
  assert.equal(await page.evaluate(async()=>!!await caches.match('/api/catalog/-2/cover-file?v=1')),false)
  console.log('PASS delayed response, account isolation and private cache')
  for (const id of [401,403,429,503]) {
    await show([id]); await page.waitForSelector('#id'+id)
    await new Promise(resolve=>setTimeout(resolve,120))
    assert.equal(count(id).length,1)
  }
  await show([-4])
  await page.waitForSelector('#id-4 [data-state=failed]')
  assert.equal(await page.$('#id-4 .cover-ph'),null)
  await page.click('#id-4 .catalog-art-retry')
  await ready(-4)
  assert.equal(count(-4).length,3)
  console.log('PASS manual retry: one request, no missing-cover star')
  await show([-3])
  await page.waitForSelector('#id-3 .catalog-art')
  await new Promise(resolve=>setTimeout(resolve,250))
  assert.equal(count(-3).length,2)
  await show([-3],true); await ready(-3,true); await ready(-3)
  assert.equal(count(-3).length,3)
  console.log('PASS single URL: explicit preview restores failed card')
  await page.evaluate(()=>window.grid(100)); await ready(100)
  await page.evaluate(()=>scrollTo(0,document.body.scrollHeight))
  await ready(219)
  await page.evaluate(()=>{scrollTo(0,0);window.grid(600)}); await ready(600)
  await page.evaluate(()=>window.grid(100)); await ready(100)
  assert.equal(count(100).length,1)
  console.log('PASS virtual grid fast scroll, filters and re-entry')
  const batch = Array.from({length:24},(_,i)=>1000+i)
  await show(batch)
  await Promise.all(batch.map(id=>ready(id)))
  assert.equal(peak, 2)
  for (const id of batch) assert.equal(count(id).filter(r=>!r.thumb).length,1)
  assert(events.length <= 12)
  assert.equal(await page.$('#id12'),null)
  console.log('PASS HTTP stop, batch 24, peak concurrent repairs', peak,'diagnostics',events)
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
