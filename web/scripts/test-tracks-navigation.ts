import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAgentUiFixture, fixtureBrowserEnv } from './agent-ui-fixture'
import { tracksNavigationForOwner } from '../src/tracks/navigationMemory'
import { coverUrl } from '../src/api'
import { trackCoverImageProps } from '../src/tracks/common'

const aliceMemory = tracksNavigationForOwner(null, 1)
aliceMemory.filter = 'watching'
aliceMemory.query = '芙莉莲'
assert.equal(tracksNavigationForOwner(aliceMemory, 1), aliceMemory, 'same owner keeps the navigation object')
for (const ownerId of [2, null, 1]) {
  const prior = ownerId === 1 ? tracksNavigationForOwner(aliceMemory, 2) : aliceMemory
  const next = tracksNavigationForOwner(prior, ownerId)
  assert.notEqual(next, prior, 'owner boundary selects a fresh object before render')
  assert.equal(next.filter, 'all')
  assert.equal(next.query, '')
}
console.log('PASS tracks memory: owner boundary selects a fresh object synchronously')

process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const fixture = await createAgentUiFixture()
const profile = mkdtempSync(join(tmpdir(), 'tracks-navigation-browser-'))
const cdnCover = 'https://i0.hdslb.com/bfs/bangumi/fixture.jpg@450w_600h.webp'
const webp = fileURLToPath(new URL('../public/assets/sagiri-avatar.webp', import.meta.url))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const originalNow = Date.now
const frozenNow = Date.now()
try {
  fixture.db.prepare('UPDATE tracks SET cover=?,bgm_tags=?,aliases=?,air_date=?,score=?').run('/assets/sagiri-avatar.webp', '["夹具"]', '["夹具别名"]', '2026-09-01', 8)
  fixture.db.exec("UPDATE tracks SET air_date='2026-09-18',score=7 WHERE bgm_id=102; UPDATE tracks SET air_date='2026-09-08',score=9 WHERE bgm_id=103")
  fixture.db.prepare('UPDATE tracks SET cover=? WHERE user_id=? AND bgm_id=101').run(cdnCover, fixture.alice)
  fixture.db.prepare("UPDATE tracks SET cover='/api/tracks/102/cover-file',cover_mime='image/webp' WHERE user_id=? AND bgm_id=102").run(fixture.alice)
  copyFileSync(webp, join(process.cwd(), 'data/covers', `${fixture.alice}_102`))
  fixture.db.prepare('UPDATE users SET tracks_public=1 WHERE id=?').run(fixture.alice)
  fixture.db.prepare('UPDATE tracks SET updated_at=? WHERE user_id=? AND bgm_id=102').run(frozenNow, fixture.alice)
  fixture.db.prepare("UPDATE tracks SET bgm_id=102,cover='/api/tracks/102/cover-file',cover_mime='image/png',updated_at=? WHERE user_id=? AND bgm_id=104").run(frozenNow, fixture.bob)
  writeFileSync(join(process.cwd(), 'data/covers', String(fixture.bob) + '_102'), png)
  if (process.argv.includes('--serve')) {
    console.log(JSON.stringify({ origin: fixture.origin, browserUrl: fixture.browserOrigin + '/', mode: 'isolated-tracks-navigation', realAiCalls: 0 }))
    await new Promise<void>(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve) })
  } else {
    fixture.db.prepare("INSERT INTO xifan_binding(bgm_id,xifan_id,xifan_name,ep_offset,source_version) VALUES(101,1001,'本地合集',12,'next')").run()
    Date.now = () => frozenNow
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
    assert(completedOutput.includes('TRACKS_COVER_REFRESH_COMPLETE'), 'TRACKS_COVER_REFRESH_INCOMPLETE')
    assert.equal(coverUrl('/api/tracks/102/cover-file?v=1-123'), '/api/tracks/102/cover-file?v=1-123', 'poster cover URL must remain displayable')
    const sample = { bgmId: 102, cover: '/api/tracks/102/cover-file', coverRevision: 'a'.repeat(32) }
    assert.equal(trackCoverImageProps(sample, undefined).src, '', 'private cover must be hidden without an active account')
    assert.notEqual(trackCoverImageProps(sample, fixture.alice).src, trackCoverImageProps(sample, fixture.bob).src, 'different accounts with the same cover revision need distinct addresses')
    const stored = fixture.db.prepare('SELECT cover, cover_mime, cover_revision, updated_at FROM tracks WHERE user_id=? AND bgm_id=102').get(fixture.alice) as { cover: string; cover_mime: string; cover_revision: string; updated_at: number }
    assert.equal(stored.cover, '/api/tracks/102/cover-file')
    assert.equal(stored.cover_mime, 'image/webp')
    assert.match(stored.cover_revision, /^[a-f0-9]{32}$/)
    assert.equal(stored.updated_at, frozenNow)
    const login = await fixture.originalFetch(fixture.origin + '/__agent-test/login/alice', { redirect: 'manual' })
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    assert(cookie)
    const sync = await fixture.originalFetch(fixture.origin + '/api/tracks/sync', { headers: { cookie } })
    const snapshot = await sync.json() as { data: Record<string, unknown>[] }
    const watched = snapshot.data.find(track => track.bgmId === 101)!
    assert.equal(watched.episode, 7, 'choosing a playback episode must not advance the journal')
    assert.equal(watched.status, 'watching')
    const syncTrack = snapshot.data.find(track => track.bgmId === 102)!
    assert.equal(syncTrack.cover, '/api/tracks/102/cover-file')
    assert.equal('coverRevision' in syncTrack, false, 'display version must not change the desktop sync contract')
    const publicCover = await fixture.originalFetch(fixture.origin + '/api/community/ui_alice/102/cover-file')
    assert.equal(publicCover.status, 200)
    assert.match(publicCover.headers.get('cache-control') ?? '', /no-store/i)
    assert(completedOutput.includes('TRACKS_NAVIGATION_CASES=5'), 'TRACKS_NAVIGATION_CASES_INCOMPLETE')
    assert.equal(fixture.metrics.modelCalls, 0)
    assert.equal(fixture.metrics.externalRequests, 0)
    console.log('PASS tracks navigation: synthetic accounts, 0 model calls, 0 external fetches')
  }
} finally {
  Date.now = originalNow
  await fixture.close()
  rmSync(profile, { recursive: true, force: true })
}
