import { Readable } from 'node:stream'

type Bucket = { second: number; incoming: number; outgoing: number }
const samples = new Map<string, Bucket[]>()

function key(uid: number, id?: string) {
  return id && /^[a-f0-9]{32}$/.test(id) ? uid + ':' + id : ''
}

function bucket(series: Bucket[]) {
  const second = Math.floor(Date.now() / 1000)
  const last = series.at(-1)
  if (last?.second === second) return last
  const next = { second, incoming: 0, outgoing: 0 }
  series.push(next)
  if (series.length > 6) series.shift()
  return next
}

export function transferRates(uid: number, id?: string) {
  const second = Math.floor(Date.now() / 1000)
  const series = samples.get(key(uid, id))
  if (!series) return null
  const recent = series.filter(b => b.second >= second - 5 && b.second < second)
  return {
    incoming: recent.reduce((n,b) => n + b.incoming, 0) / 5,
    outgoing: recent.reduce((n,b) => n + b.outgoing, 0) / 5,
  }
}

export function measureSegment(body: Readable, uid: number, id?: string) {
  const k = key(uid, id)
  if (!k) return body as unknown as ReadableStream<Uint8Array>
  if (!samples.has(k)) {
    if (samples.size >= 512) samples.delete(samples.keys().next().value!)
    samples.set(k, [])
  }
  const series = samples.get(k)!
  // 两端分别在读取上游和响应消费者拉取时记账，后者不是客户端确认收包
  const reader = (Readable.toWeb(body, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>).pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bucket(series).incoming += chunk.byteLength
      controller.enqueue(chunk)
    },
  })).getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const {done, value} = await reader.read()
      if (done) return controller.close()
      controller.enqueue(value)
      bucket(series).outgoing += value.byteLength
    },
    cancel(reason) { return reader.cancel(reason) },
  }, { highWaterMark: 0 })
}
