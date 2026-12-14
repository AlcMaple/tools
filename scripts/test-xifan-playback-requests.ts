import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { NextError } from '../web/shared/xifan-next'
import { XifanPlaybackRequests } from '../src/main/xifan/playback-requests'
import { formatPlaybackWait, type XifanPlaybackCooldown } from '../src/shared/playback-status'

const inspect = (status: number, retryAfter?: number) => (error: unknown): boolean =>
  error instanceof NextError && error.status === status && (retryAfter === undefined || error.retryAfter === retryAfter)

function setup() {
  let now = Date.now()
  let cooldown: XifanPlaybackCooldown | null = null
  const restart = () => new XifanPlaybackRequests(() => cooldown, (value) => { cooldown = value }, async () => {}, () => now)
  const moveClock = (seconds: number): void => { now += seconds * 1000 }
  return { requests: restart(), restart, moveClock }
}

async function run(): Promise<void> {
  const { requests, restart, moveClock } = setup()
  const account = new AbortController()
  let calls = 0
  const sign = async () => {
    calls++
    return `https://fixture.invalid/clip.mp4?signature=${calls}`
  }

  const repeated = await Promise.all(Array.from({ length: 20 }, () => requests.resolve(account.signal, 'ep1:line1', sign, false)))
  assert.equal(new Set(repeated).size, 1)
  assert.equal(calls, 1)
  assert.equal(await requests.resolve(account.signal, 'ep1:line1', sign, false), repeated[0])
  assert.equal(await requests.resolve(account.signal, 'ep1:line1', sign, true), 'https://fixture.invalid/clip.mp4?signature=2')
  moveClock(60)
  assert.equal(await requests.resolve(account.signal, 'ep1:line1', sign, false), 'https://fixture.invalid/clip.mp4?signature=3')

  let reply429!: () => void
  const limited = requests.resolve(account.signal, 'ep4:line1', async () => {
    calls++
    await new Promise<void>((resolve) => { reply429 = resolve })
    throw new NextError('rate_limited', '稀饭请求过于频繁', 429, 811)
  }, false)
  const queued = requests.resolve(account.signal, 'ep4:line2', sign, false)
  const failureChecks = Promise.all([assert.rejects(limited, inspect(429, 811)), assert.rejects(queued, inspect(429, 811))])
  await setImmediate()
  assert.equal(calls, 4)
  reply429()
  await failureChecks
  assert.equal(calls, 4)
  await assert.rejects(requests.resolve(account.signal, 'ep1:line1', sign, false), inspect(429, 811))
  assert.equal(calls, 4)
  const reopened = restart()
  await assert.rejects(reopened.resolve(new AbortController().signal, 'ep2:line1', sign, false), inspect(429, 811))
  moveClock(810)
  await assert.rejects(reopened.resolve(account.signal, 'ep4:line1', sign, true), inspect(429, 1))
  moveClock(1)
  await setImmediate()
  assert.equal(calls, 4)
  await reopened.resolve(account.signal, 'ep4:line1', sign, false)
  assert.equal(calls, 5)

  await assert.rejects(reopened.resolve(account.signal, 'ep4:line2', async () => {
    calls++
    throw new NextError('rate_limited', 'rate limit', 200)
  }, false), inspect(429))
  await assert.rejects(reopened.resolve(account.signal, 'ep5:line1', sign, false), inspect(429, 60))
  assert.equal(calls, 6)

  moveClock(60)
  const playback = new AbortController()
  let abortableReply!: () => void
  const shared = reopened.resolve(account.signal, 'ep7:line1', async (signal) => {
    calls++
    await new Promise<void>((resolve) => { abortableReply = resolve })
    signal.throwIfAborted()
    return 'https://fixture.invalid/shared.mp4'
  }, false, playback.signal)
  const download = reopened.resolve(account.signal, 'ep7:line1', sign, false)
  const skipped = new AbortController()
  const gone = reopened.resolve(account.signal, 'ep8:line1', sign, false, skipped.signal)
  const aborted = Promise.all([assert.rejects(shared, { name: 'AbortError' }), assert.rejects(gone, { name: 'AbortError' })])
  await setImmediate()
  playback.abort()
  skipped.abort()
  await aborted
  abortableReply()
  assert.equal(await download, 'https://fixture.invalid/shared.mp4')
  await setImmediate()
  assert.equal(calls, 7)

  account.abort()
  const switched = new AbortController()
  assert.equal(await reopened.resolve(switched.signal, 'ep7:line1', sign, false), 'https://fixture.invalid/clip.mp4?signature=8')
  let failedRequests = 0
  const busy = async () => { failedRequests++; throw new NextError('playback_service_unavailable', '稀饭播放服务暂时不可用', 503) }
  const one = reopened.resolve(switched.signal, 'ep10:line1', busy, false)
  const two = reopened.resolve(switched.signal, 'ep10:line1', busy, false)
  await Promise.all([assert.rejects(one, inspect(503)), assert.rejects(two, inspect(503))])
  assert.equal(failedRequests, 1)
  await reopened.resolve(switched.signal, 'ep10:line1', sign, false)
  assert.equal(calls, 9)

  const mediaWait = reopened.recordCooldown('media', 'HTTP_429', 2321)
  assert.equal(mediaWait.stage, 'media')
  assert.equal(formatPlaybackWait(2321), '38 分 41 秒')
  assert.equal(reopened.recordCooldown('signing', 'HTTP_429', 60).until, mediaWait.until)
  await assert.rejects(restart().resolve(switched.signal, 'ep10:line1', sign, false), inspect(429, 2321))
  await assert.rejects(reopened.resolve(switched.signal, 'ep10:line2', sign, true), inspect(429, 2321))
  moveClock(2321)
  assert.equal(reopened.activeCooldown(), null)
  await setImmediate()
  assert.equal(calls, 9)
  await reopened.resolve(switched.signal, 'ep10:line1', sign, false)
  assert.equal(calls, 10)

  const late = setup()
  let continueSign!: () => void
  const delayed = late.requests.resolve(switched.signal, 'late', async () => {
    await new Promise<void>(resolve => { continueSign = resolve })
    late.requests.guard()
    return 'https://fixture.invalid/late.mp4'
  }, false)
  const blocked = assert.rejects(delayed, inspect(429, 2321))
  await setImmediate()
  const originalLimit = late.requests.recordCooldown('media', 'HTTP_429', 2321)
  late.moveClock(0.1)
  continueSign()
  await blocked
  assert.equal(late.requests.activeCooldown()?.until, originalLimit.until)
  console.log('PASS: 签发合并和取消、账号隔离、签发与取流共用冷却、缓存地址和重启仍受限、倒计时结束后不自动请求')
}

void run().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
