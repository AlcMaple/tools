import assert from 'node:assert/strict'
import { checkSourceResponse, episodeQueue, SourcePaused } from '../server/catalog-downloads/episode-queue'

for (const status of [403, 429, 503]) assert.throws(() => checkSourceResponse(status, false), SourcePaused)
assert.throws(() => checkSourceResponse(200, true), SourcePaused)
checkSourceResponse(206, false)

const order: string[] = []
const gaps: number[] = []
let active = 0, last = 0
const submit = (name: string, ids: number[], ctl = new AbortController()) =>
  episodeQueue.enqueue(ids, ctl.signal, async id => {
    assert.equal(++active, 1)
    if (last) gaps.push(performance.now() - last)
    order.push(name + id)
    await Promise.resolve()
    last = performance.now()
    active--
    if (name === 'blocked') checkSourceResponse(429, false)
    return id
  })

const a = submit('A', [1, 2])
const ctl = new AbortController()
const cancelled = assert.rejects(submit('cancel', [1], ctl), { name: 'AbortError' })
const b = submit('B', [1, 2])
const c = submit('C', [1, 2])
ctl.abort()
await cancelled
assert.deepEqual(await Promise.all([a, b, c]), [[1, 2], [1, 2], [1, 2]])
assert.deepEqual(order, ['A1','A2','B1','B2','C1','C2'])
console.log(order.join(' → '), gaps.map(Math.round), 'ms')
for (const [i, min] of [6000,6000,5000,5000,4000].entries()) assert.ok(gaps[i] >= min)
await Promise.all([
  assert.rejects(submit('blocked', [1, 2]), /429/),
  assert.rejects(submit('next', [1]), SourcePaused),
])
await assert.rejects(submit('later', [1]), SourcePaused)
assert.deepEqual(order.slice(6), ['blocked1'])
assert.ok(gaps[5] >= 4000)
console.log('PASS: FIFO, cooldown, cancellation, source pause')
