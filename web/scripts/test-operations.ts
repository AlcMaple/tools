import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { createAgentUiFixture } from './agent-ui-fixture'
import type { Operations } from '../shared/operations'

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
try {
  process.env.FEEDBACK_ADMIN_USER_IDS = String(fixture.alice)
  const login = async (name: string) => {
    const response = await fixture.originalFetch(fixture.origin+'/__agent-test/login/'+name,{redirect:'manual'})
    return response.headers.get('set-cookie')!.split(';')[0]
  }
  const read = (cookie: string) => fixture.originalFetch(fixture.origin+'/api/auth/admins/operations',{headers:{cookie}})
  assert.equal((await read('')).status,403)
  assert.equal((await read(await login('empty'))).status,403)
  const owner = await login('alice')
  const response = await read(owner)
  assert.equal(response.status,200)
  assert.equal(response.headers.get('cache-control'),'no-store')
  const initial = await response.json() as Operations
  const repeated = await (await read(owner)).json() as Operations
  assert.deepEqual(initial.runs,repeated.runs)
  assert.deepEqual(initial.calendar,repeated.calendar)
  assert.equal('bgm' in repeated,false)
  console.log('PASS: admin only, no-store, no calendar refresh or BGM activity')
  const { recordRun, history, tally, dailyRows } = await import('../server/operation-history')
  const at = Date.now()
  for (let i=0;i<100;i++) recordRun('calendar',{at:at-2000+i,trigger:'expired',source:'tracks',duration:50,result:'updated',count:i})
  assert.equal(history('calendar').length,10)
  for (let i=0;i<1000;i++) recordRun('calendar',{at:at-1000+i,trigger:'expired',source:'tracks',duration:50,result:'failed',reason:'limited',count:null})
  assert.equal(history('calendar')[0]?.repeats,1000)
  assert.equal(history('calendar').length,10)
  recordRun('calendar',{at,trigger:'expired',source:'tracks',duration:1250,result:'updated',count:5})
  recordRun('seasons',{at:at-100,source:'batch',duration:5230,key:'1976-01',completed:2,offset:50,result:'paused',reason:'limited'})
  const updated = await (await read(owner)).json() as Operations
  assert.equal(updated.runs[0]?.count,5)
  assert.equal(updated.seasons?.runs[0]?.reason,'limited')
  assert.equal(updated.seasons?.total,200)
  const installed = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const chrome = process.env.OPS_CHROME || process.env.CHROME_PATH || (existsSync(installed) ? installed : '')
  if (chrome) {
    const { checkOperationsBrowser } = await import('./fixtures/operations-browser')
    await checkOperationsBrowser(fixture,chrome)
  } else console.log('SKIP: 未设置 OPS_CHROME 或 CHROME_PATH，跳过浏览器检查')
  const day = Math.floor((Date.now()+28800000)/86400000)*86400000-28800000
  const failed = dailyRows('metadata').find(row => row.at === day)?.failed ?? 0
  for(let i=0;i<10000;i++) tally('metadata',{failure:'limited'},day+86400000-1)
  assert.equal(dailyRows('metadata').filter(row => row.at === day).length,1)
  assert.equal(dailyRows('metadata')[0].failed,failed+10000)
  tally('metadata',{added:true},day+86400000)
  assert.equal(dailyRows('metadata')[0].failed,0)
  assert.equal(dailyRows('metadata')[1].failed,failed+10000)
  const folder = process.env.DATA_DIR+'/operations'
  assert(readdirSync(folder).every(name=>statSync(folder+'/'+name).size<=32768))
  console.log('PASS: capped history, 1000 repeated failures and 10000 item errors aggregated')
} finally { await fixture.close() }
