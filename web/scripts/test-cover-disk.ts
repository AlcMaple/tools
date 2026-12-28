import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const child = process.argv[2] === '--restart'
if (!child) process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'cover-disk-'))
const dir = process.env.DATA_DIR!
const { getBgmCover, getBgmPreview, noteImageRateLimit } = await import('../server/bgm/cover-proxy')
const raw = '/pic/cover/l/1c/9b/537738_0zLU6.jpg'
const sized = '/r/400' + raw
const file = (path: string, ext: string) => join(dir, 'bgm-cover-cache', createHash('sha1').update(path).digest('hex') + ext)
const thumb = file(sized, '.w360.webp')
let calls = 0
const jpg = await sharp('public/assets/sagiri-avatar.webp').resize(720).jpeg({quality:95}).toBuffer()
globalThis.fetch = async input => {
  calls++
  assert.ok(String(input).startsWith('https://lain.bgm.tv/'))
  if (String(input).includes('timeout')) throw new DOMException('timeout', 'TimeoutError')
  const bytes = String(input).includes('damaged') ? Buffer.from([255,216,255,217]) : jpg
  return new Response(bytes, { headers: { 'Content-Type':'image/jpeg' } })
}

if (child) {
  const result = await getBgmCover(sized)
  assert.equal(result.source, 'disk-webp')
  assert.equal((await getBgmPreview(raw)).source, 'disk-webp')
  assert.equal(calls, 0)
  console.log('PASS restart: WebP only', result.body.length)
} else try {
  writeFileSync(file(raw, '.jpg'), jpg)
  const local = await getBgmCover(sized)
  assert.equal(local.source, 'disk-original-encoded')
  assert.deepEqual(local.body, readFileSync(thumb))
  assert.equal(calls, 0)
  rmSync(file(raw, '.jpg'))
  execFileSync(process.execPath, ['--import','tsx',fileURLToPath(import.meta.url),'--restart'], { stdio: 'inherit', timeout: 15000 })
  const damaged = Buffer.from(local.body)
  damaged.fill(0, 20)
  writeFileSync(thumb, damaged)
  writeFileSync(file(sized, '.jpg'), jpg)
  assert.equal((await getBgmCover(sized)).source, 'disk-image-encoded')
  assert.equal((await getBgmCover(sized)).source, 'disk-webp')
  assert.equal(calls, 0)
  assert.deepEqual((await getBgmCover(sized,'high',false)).body, jpg)
  console.log('PASS disk original, damaged WebP, 400px, raw', jpg.length, local.body.length)

  const batch = Array.from({length:6}, (_,i) => sized.replace('0zLU6','batch'+i))
  for (const name of batch) writeFileSync(file(name,'.jpg'), jpg)
  const deadline = setTimeout(() => { throw Error('encode slots not released') }, 15000)
  try {
    const images = await Promise.all(batch.map(name => getBgmCover(name)))
    assert.ok(images.every(i=>i.source === 'disk-image-encoded'))
    writeFileSync(file(sized+'next','.jpg'),jpg)
    assert.equal((await getBgmCover(sized+'next')).source,'disk-image-encoded')
  } finally { clearTimeout(deadline) }
  assert.equal(calls,0)
  const newer = sized.replace('0zLU6','newer')
  const jobs = [getBgmCover(newer,'low'), ...Array.from({length:9},()=>getBgmCover(newer))]
  assert.ok((await Promise.all(jobs)).every(image => image.source === 'upstream-encoded'))
  assert.equal((await getBgmCover(newer)).source, 'disk-webp')
  assert.equal(calls,1)
  await assert.rejects(getBgmCover(sized+'timeout'), /timeout/)
  assert.equal(calls,2)
  await assert.rejects(getBgmCover(sized+'damaged'), /invalid cover bytes/)
  assert.throws(()=>readFileSync(file(sized+'damaged','.jpg')), {code:'ENOENT'})
  assert.equal(calls,3)
  noteImageRateLimit()
  assert.equal((await getBgmCover(sized)).source, 'disk-webp')
  await assert.rejects(getBgmCover(sized+'missing'), /rate limited/)
  assert.equal(calls,3)
  console.log('PASS encode 6+1, 10 coalesced, warm reuse, changed version, timeout, invalid upstream, 429')
} finally {
  rmSync(dir,{recursive:true,force:true})
}
