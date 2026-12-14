import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAgentUiFixture, fixtureBrowserEnv } from './agent-ui-fixture'

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
const profile = mkdtempSync(join(tmpdir(), 'good-episodes-browser-'))
try {
  fixture.db.prepare('UPDATE tracks SET cover=?, air_date=?, score=?').run('/assets/sagiri-avatar.webp', '2025-01-01', 8)
  fixture.db.prepare('UPDATE tracks SET extra=? WHERE user_id=? AND bgm_id=102').run(
    JSON.stringify({ appOrder: 9, favorite: 4 }), fixture.alice,
  )
  fixture.db.prepare('UPDATE tracks SET total_episodes=1200, extra=? WHERE user_id=? AND bgm_id=103').run(
    JSON.stringify({ episodeTotalMode: 'manual', goodEpisodes: [232, 239], goodEpisodeNotes: { 232: '保留到下一次取消', 239: '原有备注' } }), fixture.alice,
  )
  const env = fixtureBrowserEnv(fixture.browserOrigin)
  const electron = createRequire(import.meta.url)('electron') as string
  const runner = fileURLToPath(new URL('./good-episodes-browser.cjs', import.meta.url))
  const child = spawn(electron, [runner, profile], { env, stdio: 'inherit' })
  const timer = setTimeout(() => child.kill('SIGTERM'), 60_000)
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => clearTimeout(timer))
  assert.equal(code, 0, 'GOOD_EPISODES_BROWSER_EXIT')
  const row = fixture.db.prepare('SELECT extra, episode, status FROM tracks WHERE user_id=? AND bgm_id=102')
    .get(fixture.alice) as { extra: string; episode: number; status: string }
  assert.deepEqual(JSON.parse(row.extra), { appOrder: 9, favorite: 4, goodEpisodes: [3, 6], goodEpisodeNotes: {} })
  assert.equal(row.episode, 12)
  assert.equal(row.status, 'done')
  const long = fixture.db.prepare('SELECT extra FROM tracks WHERE user_id=? AND bgm_id=103').get(fixture.alice) as { extra: string }
  assert.deepEqual(JSON.parse(long.extra), {
    episodeTotalMode: 'manual', goodEpisodes: [239, 999, 1000, 1001, 1002], goodEpisodeNotes: { 239: '原有备注', 1001: '另一端的备注' },
  })
  assert.equal(fixture.metrics.externalRequests, 0)
  console.log('PASS 数据库回读 [3,6]，保留原进度、最爱值和桌面端字段')

  const login = await fixture.originalFetch(fixture.origin + '/__agent-test/login/alice', { redirect: 'manual' })
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert(cookie)
  const mark = { kind: 'set-mark', episode: 6, marked: true }
  const edit = (id: number, ownerId: number, change: unknown, session?: string) =>
    fixture.originalFetch(`${fixture.origin}/api/tracks/${id}/good-episodes`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(session ? { Cookie: session } : {}) },
      body: JSON.stringify({ ownerId, edit: change }),
    })
  const rev = () => (fixture.db.prepare('SELECT tracks_rev FROM users WHERE id=?').get(fixture.alice) as { tracks_rev: number }).tracks_rev
  const before = rev()
  assert.equal((await edit(102, fixture.alice, mark)).status, 401)
  assert.equal((await edit(102, fixture.bob, mark, cookie)).status, 409)
  const verify = `${fixture.origin}/api/tracks/102/good-episodes?ownerId=`
  assert.equal((await fixture.originalFetch(verify + fixture.bob, { headers: { Cookie: cookie } })).status, 409)
  assert.equal((await fixture.originalFetch(verify + fixture.alice, { headers: { Cookie: cookie } })).status, 200)
  assert.equal((await edit(102, fixture.alice, { ...mark, episode: 0 }, cookie)).status, 400)
  assert.equal((await edit(999, fixture.alice, mark, cookie)).status, 404)
  assert.equal((await edit(102, fixture.alice, mark, cookie)).status, 200)
  assert.equal(rev(), before)
  for (const [start, end] of [[3, 2], [0, 2], [1, 1201], [1, Number.MAX_SAFE_INTEGER], [1.5, 2]]) {
    assert.equal((await edit(103, fixture.alice, { kind: 'mark-range', start, end }, cookie)).status, 400)
  }
  assert.equal((await edit(103, fixture.alice, { kind: 'mark-range', start: 999, end: 1002 }, cookie)).status, 200)
  assert.equal(rev(), before)
  console.log('PASS 新接口保留账号校验，不复活已删条目，重复目标状态不增加版本号')

  const batchId = '5d384d9a-9ec2-4c1f-8499-a70fa6315347'
  const patch = (id: string, edits: unknown[], ownerId = fixture.alice) => fixture.originalFetch(`${fixture.origin}/api/tracks/102/good-episodes`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ ownerId, batchId: id, edits }),
  })
  const changes = [
    { kind: 'set-mark', episode: 9, marked: true },
    { kind: 'mark-range', start: 11, end: 1200 },
    { kind: 'set-note', episode: 9, text: '连点备注' },
  ]
  assert.equal((await patch(batchId, changes, fixture.bob)).status, 409)
  const receipt = await (await patch(batchId, changes)).json()
  const rejected = [{ index: 1, reason: '所选区间超出了可标记集数' }]
  assert.deepEqual(receipt, { marks: { goodEpisodes: [3, 6, 9], goodEpisodeNotes: { 9: '连点备注' } }, rejected })
  assert.equal(rev(), before + 1, 'batch changes bump the revision only once')
  const unconfirmed = await patch('5d384d9a-9ec2-4c1f-8499-a70fa6315348', [
    { kind: 'set-mark', episode: 9, marked: false, protectNote: true },
  ])
  assert.deepEqual(await unconfirmed.json(), {
    marks: receipt.marks,
    rejected: [{ index: 0, reason: '这集已有备注，确认后才能取消点亮' }],
  })
  assert.equal(rev(), before + 1, '浏览器没看到另一端刚保存的备注时，同一事务仍会保护备注')
  assert.equal((await edit(102, fixture.alice, { kind: 'set-mark', episode: 9, marked: false }, cookie)).status, 200)
  const remaining = { goodEpisodes: [3, 6], goodEpisodeNotes: {} }
  assert.deepEqual(await (await patch(batchId, changes)).json(), { marks: remaining, rejected })
  assert.equal(rev(), before + 2, 'replaying a committed batch must not overwrite a newer edit')
  assert.equal((await patch(batchId, changes.slice(0, 1))).status, 409)
  const readReceipt = (ownerId: number) => fixture.originalFetch(`${verify}${ownerId}&batchId=${batchId}`, { headers: { Cookie: cookie } })
  assert.deepEqual(await (await readReceipt(fixture.alice)).json(), { marks: remaining, rejected })
  assert.equal((await readReceipt(fixture.bob)).status, 409)
  console.log('PASS 批次按顺序保存，单项无效不影响其他修改，迟到重发只回读当前结果')
} finally {
  await fixture.close()
  rmSync(profile, { recursive: true, force: true })
}
