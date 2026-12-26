import assert from 'node:assert/strict'
import { cleanupExpiredEpisodes } from '../src/mediaCache'

const now = Date.now()
const expired = now - 31 * 86400000
const deleted: string[] = []
let reads = 0, lookups = 0
const dirs = new Map()
function episode(name: string, bgmId: number, savedAt: number) {
  const meta = { ep: 1, title: 'fixture', complete: false, bgmId, savedAt }
  dirs.set(name, {
    kind: 'directory',
    async getFileHandle() { return { getFile: async () => ({text: async () => JSON.stringify(meta)}) } },
    async *entries() {
      for (let i=0; i<300; i++) yield ['r'+i,{kind:'file',getFile:async () => { reads++; return {size:1000} }}]
    },
  })
  return meta
}
const top = {entries: () => dirs.entries(), removeEntry: async (name: string) => { deleted.push(name) }}
Object.defineProperty(globalThis,'navigator',{configurable:true,value:{storage:{getDirectory:async () => ({ getDirectoryHandle:async () => top })}}})
globalThis.fetch = async url => {
  lookups++
  if (String(url).includes('/203/')) return new Response(null,{status:503})
  if (String(url).includes('/204/')) refreshed.savedAt = now
  return Response.json({goodEpisodes: String(url).includes('/202/') ? [1] : []})
}
for (let i=0;i<8;i++) episode('active'+i,100+i,now)
await cleanupExpiredEpisodes()
console.log({reads,lookups})
assert.equal(reads,0)
assert.equal(lookups,0)
episode('old',201,expired)
episode('good',202,expired)
episode('unknown',203,expired)
const refreshed = episode('playing',204,expired)
await cleanupExpiredEpisodes()
assert.deepEqual(deleted,['old'])
assert.equal(reads,0)
console.log('PASS: expired only, protected / unknown / refreshed retained')
