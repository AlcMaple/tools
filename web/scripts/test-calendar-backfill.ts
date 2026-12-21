import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = mkdtempSync(join(tmpdir(), 'calendar-history-'))
process.env.DATA_DIR = root
process.env.NODE_ENV = 'production'
const { listSeasons, isBackfillable } = await import('../server/bgm/calendar-history')
const dir = join(root, 'calendar-seasons')
const file = (name: string) => join(dir, name)
const progress = file('.history-progress')
const paused = file('.history-paused')
const stub = join(root, 'mock.mjs')
writeFileSync(stub, `
globalThis.fetch = async url => {
  const p = new URL(url).searchParams
  console.log('request',p.get('year'),p.get('month'),p.get('offset'))
  const mode = process.env.MODE
  if(mode === 'timeout') throw new Error('fetch failed')
  if(mode === '429' || mode === '503') return new Response('', {status:Number(mode)})
  const total=mode==='empty'?0:51
  const offset=Number(p.get('offset'))
  const data=Array.from({length:Math.min(50,total-offset)},(_,i)=>({
    id:i+1+offset,platform:'TV',date:'1963-01-01',name:'sample'
  }))
  return Response.json({total,data})
}
`)
function run(mode: string, status = 0): string {
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--import', stub, 'scripts/backfill-calendar-history.ts'], {
    env: { ...process.env, MODE: mode }, encoding: 'utf8',
  })
  assert.equal(r.status, status, r.stderr)
  assert.ok((r.stdout.match(/request /g) ?? []).length <= 1)
  return r.stdout
}
function advance() {
  const s = JSON.parse(readFileSync(progress, 'utf8'))
  writeFileSync(progress, JSON.stringify({ ...s, at: 0 }))
}
try {
  const saved = JSON.stringify({ updatedAt: 1, data: [{ id: 1, items: [{ id: 1 }] }] })
  writeFileSync(file('2013-01.json'), saved)
  writeFileSync(file('1963-04.json'), saved)
  assert.equal(isBackfillable('1962-10'), false)
  assert.equal(isBackfillable('1963-01'), false)
  assert.equal(isBackfillable('2013-01'), true)
  assert.match(run('page'), /request 1963 1 0/)
  assert.equal(run('page'), '')
  assert.equal(listSeasons().some(s => s.key === '1963-01'), false)
  advance()
  assert.match(run('page'), /request 1963 1 50/)
  assert.equal(listSeasons().find(s => s.key === '1963-01')?.count, 51)
  advance()
  assert.match(run('empty'), /request 1963 7 0/)
  assert.equal(existsSync(file('1963-07.json')), false)
  assert.equal(readFileSync(file('1963-04.json'), 'utf8'), saved)
  assert.equal(readFileSync(file('2013-01.json'), 'utf8'), saved)
  for (const mode of ['429', '503', 'timeout']) {
    advance()
    assert.match(run(mode, 1), /request 1963 10 0/)
    assert.ok(existsSync(paused))
    advance()
    assert.equal(run('page'), '')
    unlinkSync(paused)
  }
  const empty = []
  for (let y = 1963; y <= 2012; y++) for (const m of ['01','04','07','10']) empty.push(y+'-'+m)
  writeFileSync(progress, JSON.stringify({ at: 0, empty }))
  assert.equal(run('page'), '')
  assert.ok(existsSync(file('.history-done')))
  console.log('PASS boundaries, partial pages, hourly cap, preserved files, empty season, 429/503/transport stop, completion')
} finally { rmSync(root, { recursive: true, force: true }) }
