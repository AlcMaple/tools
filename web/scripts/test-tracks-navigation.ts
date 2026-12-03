import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAgentUiFixture, fixtureBrowserEnv } from './agent-ui-fixture'
import { rememberTracksNavigation, tracksNavigationForOwner } from '../src/tracks/navigationMemory'

const aliceMemory = tracksNavigationForOwner(null, 1)
rememberTracksNavigation(aliceMemory, { filter: 'watching', query: '芙莉莲', tags: new Set(['周末再看']) })
assert.equal(tracksNavigationForOwner(aliceMemory, 1), aliceMemory, 'same owner keeps the navigation object')
assert.deepEqual(aliceMemory.tags, new Set(['周末再看']))
for (const ownerId of [2, null, 1]) {
  const prior = ownerId === 1 ? tracksNavigationForOwner(aliceMemory, 2) : aliceMemory
  const next = tracksNavigationForOwner(prior, ownerId)
  assert.notEqual(next, prior, 'owner boundary selects a fresh object before render')
  assert.equal(next.filter, 'all')
  assert.equal(next.query, '')
  assert.equal(next.tags.size, 0, 'owner changes select an empty tag filter')
}
console.log('PASS tracks memory: owner boundary selects a fresh object synchronously')

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
const profile = mkdtempSync(join(tmpdir(), 'tracks-navigation-browser-'))
const cdnCover = 'https://i0.hdslb.com/bfs/bangumi/fixture.jpg@450w_600h.webp'
const webp = fileURLToPath(new URL('../public/assets/sagiri-avatar.webp', import.meta.url))
try {
  fixture.db.prepare('UPDATE tracks SET cover=?,bgm_tags=?,aliases=?,air_date=?,score=?').run('/assets/sagiri-avatar.webp', '["夹具"]', '["夹具别名"]', '2026-09-01', 8)
  const setTags = fixture.db.prepare('UPDATE tracks SET user_tags=? WHERE user_id=? AND bgm_id=?')
  setTags.run('["周末再看"]', fixture.alice, 101)
  setTags.run('["等更新"]', fixture.alice, 103)
  fixture.db.prepare('UPDATE tracks SET cover=? WHERE user_id=? AND bgm_id=101').run(cdnCover, fixture.alice)
  fixture.db.prepare("UPDATE tracks SET cover='/api/tracks/102/cover-file',cover_mime='image/webp' WHERE user_id=? AND bgm_id=102").run(fixture.alice)
  copyFileSync(webp, join(process.cwd(), 'data/covers', `${fixture.alice}_102`))
  fixture.db.prepare('UPDATE users SET tracks_public=1 WHERE id=?').run(fixture.alice)
  if (process.argv.includes('--serve')) {
    console.log(JSON.stringify({ origin: fixture.origin, browserUrl: fixture.browserOrigin + '/', mode: 'isolated-tracks-navigation', realAiCalls: 0 }))
    await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve) })
  } else {
    const env = fixtureBrowserEnv(fixture.browserOrigin)
    const electron = createRequire(import.meta.url)('electron') as string
    const runner = fileURLToPath(new URL('./tracks-navigation-browser.cjs', import.meta.url))
    const child = spawn(electron, [runner, profile, webp, cdnCover], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let completedOutput = ''
    child.stdout.on('data', data => { completedOutput += data.toString(); process.stdout.write(data) })
    child.stderr.on('data', data => process.stderr.write(data))
    const timer = setTimeout(() => child.kill('SIGTERM'), 60_000)
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    }).finally(() => clearTimeout(timer))
    assert.equal(code, 0, `TRACKS_NAVIGATION_BROWSER_EXIT: ${code}`)
    assert(completedOutput.includes('TRACKS_COVER_REFERER_COMPLETE'), 'TRACKS_COVER_REFERER_INCOMPLETE')
    assert(completedOutput.includes('TRACKS_NAVIGATION_CASES=6'), 'TRACKS_NAVIGATION_CASES_INCOMPLETE')
    assert.equal(fixture.metrics.modelCalls, 0)
    assert.equal(fixture.metrics.externalRequests, 0)
    console.log('PASS tracks navigation: synthetic accounts, 0 model calls, 0 external fetches')
  }
} finally {
  await fixture.close()
  rmSync(profile, { recursive: true, force: true })
}
