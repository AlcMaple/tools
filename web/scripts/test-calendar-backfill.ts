import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = mkdtempSync(join(tmpdir(), 'calendar-history-'))
process.env.DATA_DIR = root
process.env.NODE_ENV = 'production'
const { listSeasons, isBackfillable } = await import('../server/bgm/calendar-history')
const { history } = await import('../server/operation-history')
const dir = join(root, 'calendar-seasons')
const file = (name: string) => join(dir, name)
const progress = file('.history-progress')
const paused = file('.history-paused')
const stub = join(root, 'mock.mjs')
writeFileSync(stub, `
globalThis.fetch = async url => {
  const p = new URL(url).searchParams
  const y = p.get('year'), m = p.get('month'), offset = Number(p.get('offset'))
  console.log('request', y, m, offset)
  const mode = process.env.MODE
  if (mode === 'timeout' || (mode === 'fail-page2' && offset > 0)) throw new DOMException('fixture timeout', 'TimeoutError')
  if (mode === '429' || mode === '503') return new Response('', { status: Number(mode) })
  const total = mode === 'empty' ? 0 : 51
  const data = Array.from({ length: Math.min(50, total - offset) }, (_, i) => ({
    id: i + 1 + offset, platform: 'TV', date: \`\${y}-\${String(m).padStart(2, '0')}-01\`, name: 'sample',
  }))
  return Response.json({ total, data })
}
`)

function run(mode: string, args: string[] = [], script = 'scripts/backfill-calendar-history.ts', status = 0): string {
  const r = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--import', stub, script, '--page-gap', '0', '--season-gap', '0', ...args],
    { env: { ...process.env, MODE: mode }, encoding: 'utf8' },
  )
  assert.equal(r.status, status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`)
  return r.stdout + r.stderr
}

try {
  const saved = JSON.stringify({ updatedAt: 1, data: [{ id: 1, items: [{ id: 1 }] }] })
  writeFileSync(file('2013-01.json'), saved)
  writeFileSync(file('1963-04.json'), saved)
  assert.equal(isBackfillable('1962-10'), false)
  assert.equal(isBackfillable('1963-01'), false)
  assert.equal(isBackfillable('2013-01'), true)

  // 1) 多页季度在单次运行内连续翻完（--limit 1 控制批数）
  const out1 = run('page', ['--limit', '1'])
  assert.equal(history('seasons')[0]?.result,'finished')
  assert.equal(history('seasons')[0]?.completed,1)
  assert.match(out1, /request 1963 1 0/)
  assert.match(out1, /request 1963 1 50/)
  assert.equal(listSeasons().find((s) => s.key === '1963-01')?.count, 51)
  assert.equal(existsSync(paused), false)

  // 2) 空季记入 .history-progress.empty 且不在页面展示；已有季档绝不覆盖
  const out2 = run('empty', ['--limit', '1'])
  assert.match(out2, /request 1963 7 0/)
  assert.equal(existsSync(file('1963-07.json')), false)
  assert.equal(listSeasons().some((s) => s.key === '1963-07'), false)
  assert.equal(readFileSync(file('1963-04.json'), 'utf8'), saved)
  assert.equal(readFileSync(file('2013-01.json'), 'utf8'), saved)

  // 3) 429 / 503 / 超时保留暂停标记且不自动重试；--dry-run 在暂停态仍可读
  for (const mode of ['429', '503', 'timeout']) {
    const failOut = run(mode, ['--limit', '1'], 'scripts/backfill-calendar-history.ts', 1)
    assert.equal(history('seasons')[0]?.result,'paused')
    assert.equal(history('seasons')[0]?.reason,mode==='429'?'limited':mode==='503'?'upstream':'timeout')
    assert.match(failOut, /request 1963 10 0/)
    assert.ok(existsSync(paused))
    assert.equal(run('page', ['--limit', '1']), '')
    const dry = run('page', ['--dry-run'])
    assert.match(dry, /当前已暂停/)
    assert.match(dry, /1963-10/)
    unlinkSync(paused)
  }

  // 4) 多页季度第 2 页超时暂停后，手动 --resume 直接从 offset 50 续传，不重打第 1 页
  const partialOut = run('fail-page2', ['--limit', '1'], 'scripts/backfill-calendar-history.ts', 1)
  assert.match(partialOut, /request 1963 10 0/)
  assert.match(partialOut, /request 1963 10 50/)
  assert.ok(existsSync(paused))
  assert.match(readFileSync(paused, 'utf8'), /1963-10 offset=50/)
  // warm:seasons 未传 --resume 时应明确报错提示而不是静默成功
  assert.match(run('page', ['--early-only', '--limit', '1'], 'scripts/warm-calendar-seasons.ts', 1), /存在暂停标记/)
  const resumedOut = run('page', ['--early-only', '--limit', '1', '--resume'], 'scripts/warm-calendar-seasons.ts', 0)
  assert.equal(history('seasons')[0]?.result,'finished')
  assert.equal(history('seasons')[1]?.offset,50)
  assert.doesNotMatch(resumedOut, /request 1963 10 0/)
  assert.match(resumedOut, /request 1963 10 50/)
  assert.equal(listSeasons().find((s) => s.key === '1963-10')?.count, 51)
  assert.equal(existsSync(paused), false)

  // 5) 全部早期季度完成后写 .history-done 并停用后续触发；warm:seasons 仍可继续补 2013+ 缺失季度
  const empty = []
  for (let y = 1963; y <= 2012; y++) for (const m of ['01', '04', '07', '10']) empty.push(`${y}-${m}`)
  writeFileSync(progress, JSON.stringify({ at: 0, empty }))
  assert.equal(run('page'), '')
  assert.ok(existsSync(file('.history-done')))
  assert.equal(run('page'), '')
  const warmDry = run('page', ['--dry-run'], 'scripts/warm-calendar-seasons.ts')
  assert.match(warmDry, /待补季度/)
  const warmModern = run('page', ['--limit', '1'], 'scripts/warm-calendar-seasons.ts')
  assert.match(warmModern, /收录 51/)

  console.log('PASS boundaries, continuous multi-page run, mid-season resume, preserved files, empty season, 429/503/timeout pause, completion')
} finally {
  rmSync(root, { recursive: true, force: true })
}
