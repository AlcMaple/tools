import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { createAgentUiFixture } from './agent-ui-fixture'
import type { MetadataGap, Operations } from '../shared/operations'

if (process.argv[2] === '--restart') {
  assert(process.env.DATA_DIR?.includes('maple-agent-ui-'))
  const { issueHistory, recordFollowup } = await import('../server/backfill-diagnostics')
  const { db } = await import('../server/db')
  const { dailyRows } = await import('../server/operation-history')
  assert.equal(dailyRows('metadata')[0].failed,2)
  assert.equal(dailyRows('metadata')[0].added,2)
  const prior = () => issueHistory('metadata').items.find(r => r.bgmId === 429007)!
  const trackId = db.prepare('SELECT min(id) FROM tracks WHERE bgm_id=429007').pluck().get() as number
  assert.equal(issueHistory('covers').items.find(r => r.bgmId === 302)?.followup?.result, 'cover')
  assert.equal(prior().code, 'HTTP 503')
  recordFollowup({ source:'detail', bgmId:429007, trackId:trackId + 123 }, 'detail')
  assert(!prior().followup)
  const urls: string[] = []
  globalThis.fetch = async input => {
    urls.push(String(input))
    return Response.json({date:'2020-06-08',tags:[{name:'样本'}],rating:{score:8}})
  }
  const { default: tracks } = await import('../server/tracks')
  const response = await tracks.request('/', {headers:{cookie:process.env.FIXTURE_SESSION!}})
  assert.equal(response.status,200)
  for (let i=0;i<60 && !prior().followup;i++) await delay(50)
  assert.deepEqual(urls,['https://api.bgm.tv/v0/subjects/429007'])
  assert.equal(prior().followup?.result, 'detail')
  assert.deepEqual(prior().followup?.fields, ['bgm_tags','air_weekday','air_date','score'])
  db.close()
  process.exit(0)
}

if (process.argv[2] === '--corrupt') {
  const dir = process.env.DATA_DIR!
  assert(dir.includes('maple-agent-ui-'))
  const file = join(dir,'operations','metadata-issues.json')
  writeFileSync(file,'{"broken":')
  const { issueHistory, recordFailure } = await import('../server/backfill-diagnostics')
  assert.equal(issueHistory('metadata').unavailable,true)
  recordFailure({source:'import',bgmId:100,trackId:100},'subject',Error('HTTP 503'),Date.now())
  assert.equal(issueHistory('metadata').items.length,1)
  assert.equal(readFileSync(file,'utf8'),'{"broken":')
  process.exit(0)
}

process.env.AGENT_UI_FIXTURE = '1'
process.env.NODE_ENV = 'test'
const f = await createAgentUiFixture()
const { db, origin, originalFetch } = f
const now = Date.now
const day = 86_400_000
const root = process.env.DATA_DIR!
const folder = join(root, 'operations')
const calls: string[] = []
let respond: (url: URL) => Response | Promise<Response> = () => { throw Error('UNEXPECTED_UPSTREAM') }
globalThis.fetch = async input => {
  const url = new URL(String(input))
  calls.push(url.hostname + url.pathname)
  return respond(url)
}

const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 120; i++) {
    if (condition()) return
    await delay(50)
  }
  assert.fail('等待本地任务完成超时：' + calls.join(', '))
}
const login = async (name: string) => (await originalFetch(origin + '/__agent-test/login/' + name,
  {redirect:'manual'})).headers.get('set-cookie')!.split(';')[0]
async function api(cookie: string, path: string, body?: unknown) {
  const result = await originalFetch(origin + '/api/' + path, {
    method: body ? 'POST' : 'GET', headers: { cookie, origin, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  assert(result.ok, path + ' ' + result.status)
  return result.json()
}

try {
  process.env.FEEDBACK_ADMIN_USER_IDS = String(f.alice)
  const alice = await login('alice'), bob = await login('bob')
  const overview = () => api(alice, 'auth/admins/operations') as Promise<Operations>
  const { backfillCode, issueHistory, recordFailure, recordFollowup } = await import('../server/backfill-diagnostics')
  const { backfillNextCover, saveCatalogCover, clearCatalogCover, getCatalogItem, saveCatalogText } = await import('../server/bgm/catalog')
  const { dailyRows, recordRun } = await import('../server/operation-history')
  const { backfillView } = await import('../src/BackfillDetails')
  const index = new Database(join(root,'bgm_index.db'))
  index.exec(`CREATE TABLE anime (bgm_id INTEGER PRIMARY KEY, name TEXT, name_cn TEXT, date TEXT, score REAL, nsfw INTEGER);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO anime VALUES (301,'','旧版记录','',9,0),(302,'','星河邮局','',8,0),(303,'','春日列车','',7,0),
      (304,'','云上时光','',6,0),(305,'','保留原封面','',5,0),(306,'','RESTRICTED_TITLE','',4,1),
      (307,'','无图老番','1999-01-01',4,0),(308,'','受限','',10,1),(309,'','受限标签','',10,0),
      (310,'','保护条目','',10,0),(311,'','历史手动封面','',10,0),(8000000000000001,'','归档条目','',10,0);
    ALTER TABLE anime ADD COLUMN tags TEXT DEFAULT '[]';
    UPDATE anime SET tags='["R18"]' WHERE bgm_id=309;
    CREATE TABLE protected_anime (bgm_id INTEGER PRIMARY KEY);
    INSERT INTO protected_anime VALUES (310)`)
  index.prepare('UPDATE anime SET date=? WHERE bgm_id=305').run(new Date(Date.now()-20*day).toISOString().slice(0,10))
  index.close()
  const insert = db.prepare('INSERT INTO anime_cover(bgm_id,path,status,checked_at) VALUES(?,?,?,?)')
  insert.run(301,'','error',Date.now()-day)
  insert.run(305,'https://lain.bgm.tv/pic/old.jpg','ok',Date.now()-31*day)
  insert.run(306,'','error',Date.now()-2*day)
  insert.run(307,'','none',Date.now()-181*day)
  db.exec(`INSERT INTO catalog_override(bgm_id,cover_url,updated_at) VALUES(311,'https://example.test/manual.jpg',1)`)
  const yesterday = Math.floor((Date.now()+28800000)/day)*day-28800000-day
  recordRun('covers',{at:yesterday,last:yesterday+3600000,added:0,tags:0,aliases:0,failed:12,reason:'timeout'})
  const old = await overview()
  assert.deepEqual(old.issues?.covers.items.map(r => [r.bgmId,r.code]), [[301,'LEGACY'],[306,'LEGACY']])
  assert.equal(old.issues?.covers.items[1].title,'')
  assert.equal(old.issues?.covers.items[1].eligibleAt,null)
  assert.match(backfillView(old.issues?.covers,old.coverDays,old.at)!.notes.join(''),/12 次失败只留了日汇总/)
  assert.equal(old.covers.unchecked,3)
  assert.equal(calls.length,0)
  assert.equal(backfillCode(new Error('HTTP 503 for https://api.bgm.tv/v0/subjects/429007')), 'HTTP 503')
  assert.equal(backfillCode(new Error('cover queue full')), 'QUEUE_FULL')
  assert.equal(backfillCode(new Error('BGM cover rate limited')), 'COOLDOWN')
  assert.equal(backfillCode(new Error('fetch failed', {cause: Object.assign(new Error(), {code:'ENOTFOUND'})})), 'ENOTFOUND')
  assert.equal(backfillCode(new Error('private api-key=SECRET_429')), 'UNKNOWN')
  console.log('PASS: 旧日汇总不推断逐条原因，历史错误标记、队满、冷却、DNS、HTTP 状态码各自独立')

  const png = await sharp({create:{width:8,height:8,channels:3,background:'#246a62'}}).png().toBuffer()
  const image = (code: number) => (url: URL) => url.hostname === 'api.bgm.tv'
    ? Response.json({images:{large:'https://lain.bgm.tv/pic/cover/l/af/fa/' + url.pathname.split('/').pop() + '_fixture.png'}})
    : new Response(code === 200 ? new Uint8Array(png) : null, {status:code,headers:{'content-type':'image/png'}})
  const timeout = (): never => { throw new DOMException('PRIVATE_TIMEOUT_TEXT','TimeoutError') }
  const issue = (id: number) => issueHistory('covers').items.find(r => r.bgmId === id)!
  const due = (id: number) => db.prepare('UPDATE anime_cover SET checked_at=? WHERE bgm_id=?').run(Date.now()-40*day,id)
  let offset = 0
  Date.now = () => now() + offset
  async function step(fn: typeof respond, expected: string, count: number) {
    offset += 2500
    respond = fn
    const before = calls.length
    assert.equal(await backfillNextCover(), expected)
    assert.equal(calls.length - before, count)
  }
  const upload = (id: number) => saveCatalogCover(id, new File([new Uint8Array(png)],'manual.png',{type:'image/png'}), f.alice)
  const defaults = () => db.prepare('SELECT * FROM anime_cover ORDER BY bgm_id').all()
  const initial = defaults()
  saveCatalogText(302, { nameCn:null, tags:['手动标签'] }, f.alice)
  for (const id of [301,302,303,304,305,307]) await upload(id)
  const manual = await overview()
  assert.equal(manual.covers.unchecked,0)
  assert.equal(manual.issues?.covers.items[0].eligibleAt,null)
  const view = backfillView(manual.issues?.covers,manual.coverDays,manual.at)!
  assert.deepEqual(view.counts.map(group=>group.text),['2 组已跳过'])
  assert.match(view.lines.join('\n'),/使用管理员封面，跳过自动补全/)
  assert(!issue(301).followup)
  await step(timeout,'empty',0)
  assert.deepEqual(defaults(),initial)
  for (const id of [305,307]) assert.match(getCatalogItem(id)!.cover,/^\/api\/catalog\//)
  for (const id of [301,302,303,304,305]) await clearCatalogCover(id,f.alice)
  db.exec(`INSERT INTO catalog_override(bgm_id,cover_url,updated_at) VALUES(303,'https://example.test/…jpg',1)`)
  db.prepare(`INSERT INTO tracks(user_id,bgm_id,title,cover,cover_mime)
    VALUES(?,302,'本人的图','/api/tracks/302/cover-file','image/png')`).run(f.alice)
  writeFileSync(join(root,'covers',f.alice+'_302'),png)
  const restored = await overview()
  assert.equal(restored.covers.unchecked,3)
  assert.equal(restored.issues?.covers.items[0].eligibleAt,old.issues?.covers.items[0].eligibleAt)
  assert.equal(getCatalogItem(305)?.cover,'https://lain.bgm.tv/pic/old.jpg')
  console.log('PASS: 受限、受保护、归档、管理员上传及有效历史封面均零回源；未查数和失败跟进随恢复默认立即还原')

  await step(timeout,'checked',1)
  assert.deepEqual([issue(302).stage,issue(302).code],['subject','TIMEOUT'])
  const waiting = backfillView((await overview()).issues?.covers,[],Date.now())!.items.find(r=>r.bgmId===302)!
  assert.equal(waiting.status,'系统稍后检查')
  const review = (cookie:string,confirmedAt:number|null,lastAt=waiting.lastAt) =>
    originalFetch(origin+'/api/auth/admins/operations/covers',{method:'POST',
      headers:{cookie,origin,'content-type':'application/json'},
      body:JSON.stringify({expectedOwner:f.alice,bgmId:302,lastAt,confirmedAt})})
  const beforeReview = calls.length
  assert.equal((await review(bob,null)).status,403)
  assert.equal((await review(alice,null,waiting.lastAt-1)).status,409)
  assert.equal((await review(alice,null)).status,200)
  assert.equal((await review(alice,null)).status,409)
  const checked = backfillView((await overview()).issues?.covers,[],Date.now())!.items.find(r=>r.bgmId===302)!
  assert(checked.confirmedAt && checked.noPoster && !checked.pending && !checked.waiting)
  assert(checked.copied.includes('管理员已确认') && checked.copied.includes('TIMEOUT'))
  assert(JSON.parse(readFileSync(join(root,'operations','covers-issues.json'),'utf8')).items[0].confirmedAt)
  assert.equal((await review(alice,checked.confirmedAt)).status,200)
  assert(!issue(302).confirmedAt)
  assert.equal(calls.length,beforeReview)
  console.log('PASS: 管理员确认缺图、持久化、撤销、拒绝过期请求和非管理员，零回源')
  assert(!waiting.pending && waiting.copied.includes('TIMEOUT'))
  assert.deepEqual(readFileSync(join(root,'covers',f.alice+'_302')),png)
  assert.equal(issue(302).eligibleAt, Number(db.prepare('SELECT checked_at FROM anime_cover WHERE bgm_id=302').pluck().get())+7*day)
  await step(image(503),'checked',2)
  assert.deepEqual([issue(303).stage,issue(303).code],['image','HTTP 503'])

  const restrict = (flag: number) => {
    const h = new Database(join(root,'bgm_index.db'))
    h.prepare('UPDATE anime SET nsfw=? WHERE bgm_id=304').run(flag)
    h.close()
  }
  const beforeQueue = calls.length
  const queued = backfillNextCover()
  restrict(1)
  assert.equal(await queued,'checked')
  assert.equal(calls.length,beforeQueue)
  restrict(0)
  const beforeRace = defaults()
  await step(async url => { await upload(304); return image(200)(url) },'checked',1)
  assert.equal(calls.at(-1),'api.bgm.tv/v0/subjects/304')
  await clearCatalogCover(304,f.alice)
  await step(url => {
    // 条目响应读完后，图片还在等异步磁盘缓存检查
    if (url.hostname === 'api.bgm.tv') setImmediate(() => {
      db.exec("INSERT INTO catalog_override(bgm_id,cover_url,updated_at) VALUES(304,'https://example.test/late.jpg',1)")
    })
    return image(200)(url)
  },'checked',1)
  assert.match(getCatalogItem(304)!.cover,/^\/api\/catalog\//)
  await clearCatalogCover(304,f.alice)
  await step(url => {
    if (url.hostname === 'api.bgm.tv') return Response.json({images:{large:'https://lain.bgm.tv/pic/cover/l/aa/bb/304_late.png'}})
    restrict(1)
    return image(200)(url)
  },'checked',2)
  restrict(0)
  await step(async () => { await upload(304); return new Response(null,{status:503}) },'checked',1)
  assert.deepEqual(defaults(),beforeRace)
  assert(!issue(304))
  await clearCatalogCover(304,f.alice)
  console.log('PASS: 条目发出前转为受限、图片发出前换图均跳过；取图中转受限和换图后迟到的 503 均不更新记录')

  await step(image(200),'checked',2)
  assert(!issue(302).followup && !issue(303).followup)
  await step(timeout,'checked',1)
  assert.equal(issue(305).kept,true)
  assert.equal(db.prepare('SELECT path FROM anime_cover WHERE bgm_id=305').pluck().get(),'https://lain.bgm.tv/pic/old.jpg')
  assert.equal((await overview()).covers.unchecked,0)
  await step(timeout,'empty',0)
  await clearCatalogCover(307,f.alice)
  await step(() => Response.json({id:307, images:null}),'checked',1)
  assert.equal(calls.at(-1),'api.bgm.tv/v0/subjects/307')
  await step(timeout,'empty',0)
  console.log('PASS: 个人封面、仅改标签、截断的旧链接不阻挡补图，老番恢复默认后按原到期时间复查')

  const { getBgmCover } = await import('../server/bgm/cover-proxy')
  const path = '/r/400/pic/cover/l/aa/bb/guarded'
  const stop = () => { throw new Error('COVER_STOPPED') }
  const beforeImage = calls.length
  respond = image(200)
  await assert.rejects(getBgmCover(path+'.png','low',true,stop),/COVER_STOPPED/)
  assert.equal(calls.length,beforeImage)
  for (const priority of ['high','low'] as const) {
    const sharedPath = path + priority + '.png'
    await Promise.all([getBgmCover(sharedPath,'low',true,stop),getBgmCover(sharedPath,priority)])
  }
  assert.equal(calls.length-beforeImage,2)
  console.log('PASS: 图片排队后仍可跳过单独的补全请求，同图前台和周历共用下载各只取一次')
  due(302)
  await step(timeout,'checked',1)
  assert.equal(issue(302).failures,2)
  assert(backfillView((await overview()).issues?.covers,[],Date.now())!.items.find(r=>r.bgmId===302)?.pending)
  assert(issue(302).firstAt < issue(302).lastAt)
  assert.equal((await review(alice,null,issue(302).lastAt)).status,200)
  due(302)
  await step(image(200),'checked',2)
  assert.equal(issue(302).followup?.result,'cover')
  assert(!issue(302).confirmedAt)
  assert(!issue(303).followup)
  due(301)
  await step(() => Response.json({id:301,images:{large:'',common:''}}),'checked',1)
  assert.equal(issue(301).followup?.result,'noPoster')
  due(305)
  await step(() => Response.json({id:305}),'checked',1)
  assert.equal(issue(305).followup?.result,'kept')
  assert.equal(dailyRows('covers')[0].noPoster,3)
  assert.equal(dailyRows('covers')[0].added,2)
  assert.equal(dailyRows('covers')[0].failed,4)
  const noPoster = backfillView((await overview()).issues?.covers,[],Date.now())!.items.find(r=>r.bgmId===301)!
  assert(!noPoster.pending && !noPoster.filled && noPoster.copied.includes('BGM 暂无封面'))
  due(301)
  await step(image(200),'checked',2)
  assert.equal(issue(301).followup?.result,'cover')
  for (const [response, code] of [
    [new Response(null,{status:404}), 'HTTP 404'],
    [Response.json({}), 'INVALID_SUBJECT'],
    [Response.json({id:305,images:{large:'https://example.test/invalid'}}), 'INVALID_URL'],
  ] as const) {
    due(305)
    await step(() => response,'checked',1)
    assert.equal(issue(305).code,code)
    assert.equal(dailyRows('covers')[0].noPoster,3)
    assert.equal(db.prepare('SELECT path FROM anime_cover WHERE bgm_id=305').pluck().get(),'https://lain.bgm.tv/pic/old.jpg')
  }
  due(303)
  await step(image(429),'paused',2)
  assert.equal(issue(303).code,'HTTP 429')
  await step(image(200),'paused',1)
  assert.equal(issue(303).code,'COOLDOWN')
  assert.equal(issueHistory('covers').items.find(r => r.code === 'HTTP 503')?.laterFailure?.code,'COOLDOWN')
  console.log('PASS: 实际封面任务查询、图片、保留旧图、复查无图、同条恢复、重复失败、429 暂停与冷却；503 未重试')

  db.exec(`UPDATE tracks SET extra='{"detailChecked":true}'`)
  const track = db.prepare("INSERT INTO tracks(user_id,bgm_id,title) VALUES(?,429007,'PRIVATE_WATCH_NAME')")
  track.run(f.alice)
  track.run(f.bob)
  const meta = () => issueHistory('metadata').items
  respond = () => new Response(null, {status:503})
  const before = calls.length
  await api(alice,'tracks')
  await waitFor(() => meta().some(r => r.bgmId === 429007))
  await api(alice,'tracks')
  respond = () => Response.json({tags:[{name:'样本'}],infobox:[{key:'别名',value:'样本别名'}]})
  await api(bob,'tracks')
  await waitFor(() => dailyRows('metadata')[0]?.added === 1)
  assert.equal(calls.length - before,2)
  assert.equal(meta()[0].code,'HTTP 503')
  assert.equal(meta()[0].source,'detail')
  assert(!meta()[0].followup)
  assert.equal(dailyRows('metadata')[0].aliases,1)
  assert.equal(dailyRows('metadata')[0].tags,1)
  respond = url => url.pathname.endsWith('/collections') ? Response.json({total:1,data:[{
    subject_id:400012, type:3, ep_status:1, subject:{name:'PRIVATE_IMPORT_TITLE',type:2},
  }]}) : timeout()
  await api(alice,'tracks/import/bgm',{bgmUserId:'PRIVATE_IMPORT_ACCOUNT'})
  await waitFor(() => meta().some(r => r.source === 'import'))
  assert.equal(meta()[0].code,'TIMEOUT')
  respond = () => Response.json({tags:[{name:'导入标签'}]})
  await api(alice,'tracks')
  await waitFor(() => meta().some(r => r.followup?.result === 'tags'))
  assert.equal(meta().find(r => r.source === 'import')?.followup?.result,'tags')
  assert(!meta().find(r => r.bgmId === 429007)?.followup)
  console.log('PASS: 实际追番读取和收藏导入，另一用户同番成功未销账，原记录详情补标签后才更新导入结果')

  const total = calls.length
  const data = await overview()
  assert.equal(data.issues?.covers.items.find(r => r.bgmId === 302)?.title, '星河邮局')
  assert.equal(data.issues?.metadata.items.find(r => r.bgmId === 429007)?.title,'')
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_|RESTRICTED_TITLE|trackId|user_id|ui_alice|ui_bob|https?:\/\//)
  assert.doesNotMatch(readFileSync(join(folder,'metadata-issues.json'),'utf8'),/PRIVATE_|user_id|ui_alice|ui_bob|https?:\/\//)
  assert.deepEqual((await overview()).issues,data.issues)
  assert.equal(calls.length,total)
  const runChild = (test:string) => {
    const child = spawnSync(process.execPath,['--import','tsx',fileURLToPath(import.meta.url),test],
      {encoding:'utf8',cwd:fileURLToPath(new URL('..', import.meta.url)),env:{...process.env,FIXTURE_SESSION:alice}})
    assert.equal(child.status,0,child.stdout+child.stderr)
  }
  runChild('--restart')
  console.log('PASS: 仅公开索引名；响应与落盘无私人番名、请求文本或账号；读取零回源，进程重启可继续匹配原记录')

  const repairPath = 'auth/admins/operations/metadata'
  const scan = {expectedOwner:f.alice,action:'scan'}
  const requestScan = (cookie:string) => originalFetch(origin+'/api/'+repairPath,{method:'POST',
    headers:{cookie,origin,'content-type':'application/json'},body:JSON.stringify(scan)})
  assert.equal((await requestScan(bob)).status,403)
  const added = db.prepare("INSERT INTO tracks(user_id,bgm_id,title) VALUES(?,498888,'PRIVATE_TITLE')").run(f.alice)
  recordFailure({source:'detail',trackId:Number(added.lastInsertRowid),bgmId:498888},'subject',new Error('HTTP 503'),Date.now())
  const start = calls.length
  const gaps = await api(alice,repairPath,scan) as MetadataGap[]
  assert.doesNotMatch(JSON.stringify(gaps),/PRIVATE|trackId|user_id/)
  const gap = gaps.find(r=>r.bgmId===498888)!
  assert(gap.traced && gap.fields.includes('bgm_tags'))
  assert.equal(calls.length,start)
  const repair = {...scan,action:'repair',key:gap.key,bgmId:gap.bgmId}
  respond = () => Response.json({tags:[{name:'手动补全'}]})
  assert.deepEqual(await api(alice,repairPath,repair),{fields:['bgm_tags']})
  assert.equal(meta().find(r=>r.bgmId===498888)?.followup?.result,'detail')
  assert.deepEqual(await api(alice,repairPath,repair),{stale:true})
  assert.equal(calls.length,start+1)
  console.log('PASS: 管理员本地检查零回源、逐条补全、过期操作不重复请求')

  const originalWarn = console.warn
  try {
    console.warn = () => {}
    for (let id=1; id<=90; id++) {
      const target = { source:'detail' as const, bgmId:id, trackId:id }
      recordFailure(target,'save',Object.assign(new Error('PRIVATE_WRITE'),{code:'SQLITE_CONSTRAINT_UNIQUE'}),Date.now())
      recordFollowup(target,'unchanged')
    }
    assert.equal(meta().length,64)
    assert.equal(issueHistory('metadata').truncated,true)
    assert.equal(meta()[0].code,'SQLITE_CONSTRAINT')
    assert(statSync(join(folder,'metadata-issues.json')).size <= 32768)
    recordFollowup({source:'detail',bgmId:90,trackId:90},'detail',['aliases'])
    assert.equal(meta()[0].followup?.result,'detail')
    assert.deepEqual(meta()[0].followup?.fields,['aliases'])
  } finally { console.warn = originalWarn }
  runChild('--corrupt')
  console.log('PASS: 保留 64 组、无新增后补成、溢出提示、单份不超过 32 KiB，坏文件保留且不阻断记账')
} finally {
  Date.now = now
  await f.close()
}
