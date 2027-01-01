import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'player-log-'))
process.env.DATA_DIR = root
try {
  const { acceptPlayerLog, pruneFragments } = await import('../server/player/diagnostics')
  const dir = join(root, 'player-diagnostics')
  const now = Date.UTC(2030, 0, 1)
  const path = join(dir, '2030-01-01.log')
  for (let i = 0; i < 10; i++) {
    assert.equal(acceptPlayerLog('hls-frag incident=' + i + ' reason=idle action=check progressBytes=376', now), i < 3)
  }
  assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 3)
  acceptPlayerLog('hls-frag url=https://example.invalid/?token=secret', now)
  for (let i = 0; i < 1500; i++) {
    acceptPlayerLog('hls-frag sn=' + i + ' reason=' + 'a'.repeat(400), now + Math.floor(i / 50) * 60000)
  }
  assert.ok(statSync(path).size > 255 * 1024 && statSync(path).size <= 256 * 1024)
  assert.ok(!readFileSync(path, 'utf8').includes('secret'))
  const keep = join(dir, '2030-01-01.log.bak')
  writeFileSync(keep, '')
  pruneFragments(now + 179 * 86400000)
  assert.ok(existsSync(path))
  pruneFragments(now + 180 * 86400000)
  assert.ok(!existsSync(path) && existsSync(keep))
  console.log('PASS player log retention, overflow, redaction and deduplication')
} finally {
  rmSync(root, { recursive: true })
}
