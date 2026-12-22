import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'

const dir = mkdtempSync(join(tmpdir(), 'player-catalog-'))
process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
process.env.NODE_ENV = 'production'
process.env.DATA_DIR = dir
process.env.AUTH_SECRET = randomBytes(48).toString('hex')
const {db} = await import('../server/db')
const {issueSession} = await import('../server/auth')
const {default:player} = await import('../server/player')
const fixture = JSON.parse(readFileSync(new URL('./fixtures/xifan-next.json',import.meta.url),'utf8'))
const flight = '1:' + JSON.stringify(['$', 'section', null, fixture.detail]) + '\n'
const html = '<script>self.__next_f.push(' + JSON.stringify([1, flight]) + ')</script>'
const app = new Hono()
app.get('/login', async c => {
  const username = 'fixture' + c.req.query('n')
  const uid = Number(db.prepare('INSERT INTO users(username,pass_hash,created_at) VALUES(?,?,?)').run(username,'unused',new Date().toISOString()).lastInsertRowid)
  await issueSession(c, {uid,username,tv:0})
  return c.text('ok')
})
app.route('/api/player',player)
const realFetch = globalThis.fetch
const timeout = AbortSignal.timeout
let detail = 0, sign = 0, failure = ''
// 只缩短夹具的超时，走生产的组合信号和排队逻辑
AbortSignal.timeout = ms => timeout(ms === 20000 ? 1800 : ms)
globalThis.fetch = async (input,init) => {
  const path = new URL(String(input)).pathname
  const catalog = path === '/anime/3412'
  if (catalog) detail++
  else {assert.equal(path,'/functions/v1/issue-web-playback');sign++}
  if (failure === (catalog ? 'detail' : 'sign')) {
    const signal = init!.signal!
    return new Promise((_, reject) => {
      const guard = setTimeout(() => reject(new Error('missing abort')), 3000)
      signal.addEventListener('abort', () => { clearTimeout(guard); reject(signal.reason) }, { once: true })
    })
  }
  if (catalog) return new Response(html)
  if (failure) return Response.json({code:'HTTP_'+failure},{status:Number(failure)})
  const url = 'https://example.invalid/video.m3u8'
  return Response.json({...fixture.playback,url,source_id:4})
}
try {
  const get = async (n:number) => {
    const cookie = (await app.request('/login?n='+n)).headers.get('set-cookie')!.split(';')[0]
    return (suffix='') => app.request('/api/player/playlist?src=xifan&id=3412&ep=1'+suffix,{headers:{Cookie:cookie}})
  }
  const first = await get(1)
  const catalog = '&catalog=1'
  const d = await (await first(catalog)).json()
  assert.equal(d.title,'LV999的村民')
  assert.equal(d.lines.length,3)
  assert.equal(d.first,null)
  assert.deepEqual([detail,sign],[1,0])
  failure='sign'
  const [a,b]=await Promise.all([first(),first()])
  assert.equal(a.status,504)
  assert.equal((await b.json()).code,'XIFAN_PLAYBACK_TIMEOUT')
  assert.deepEqual([detail,sign],[1,1])
  assert.deepEqual((await (await first(catalog)).json()).eps,d.eps)
  for(const code of [403,429,503]){
    failure=String(code)
    const before=sign
    assert.equal((await first()).status,code===503?502:code)
    assert.equal(sign,before+1)
  }
  failure=''
  const success=await (await first()).json()
  assert.equal(success.first.kind,'hls')
  assert.equal((await first()).status,200)
  assert.deepEqual([detail,sign],[1,5])
  failure='detail'
  const other=await get(2)
  const bad=await other(catalog)
  assert.equal(bad.status,504)
  assert.equal((await bad.json()).code,'XIFAN_DETAIL_TIMEOUT')
  assert.deepEqual([detail,sign],[2,5])
  console.log('PASS catalog, singleflight, timeout stages, manual retry, 403/429/503, cache and account isolation')
} finally {
  globalThis.fetch=realFetch
  AbortSignal.timeout=timeout
  db.close()
}
