import type { CatalogItem } from './api'

const BLOCK_SIZE = 96
const DECODED_BLOCKS = 3
const COMPRESSION_START = 2048
type Restore = () => CatalogItem[]
type Compress = (items: CatalogItem[]) => Restore
let compressor: Promise<Compress | void> | undefined

// 短列表的资料比压缩器自身还小。旧标签页即使取不到压缩器，也可以继续浏览已有资料
function loadCompressor(): Promise<Compress | void> {
  return compressor ??= import('fflate').then(({ deflateSync, inflateSync, strFromU8, strToU8 }) =>
    (items: CatalogItem[]): Restore => {
      const bytes = deflateSync(strToU8(JSON.stringify(items)), { level: 1, mem: 1 })
      return () => JSON.parse(strFromU8(inflateSync(bytes)))
    },
  ).catch(error => reportError(error))
}

interface Block {
  ids: number[]
  hasCover: boolean
  data: CatalogItem[] | Restore
}

function splitBlocks(items: CatalogItem[]): Block[] {
  const blocks: Block[] = []
  for (let start = 0; start < items.length; start += BLOCK_SIZE) {
    const batch = items.slice(start, start + BLOCK_SIZE)
    blocks.push({
      ids: batch.map(item => item.bgmId),
      hasCover: batch.some(item => !!item.cover),
      data: batch,
    })
  }
  return blocks
}

// 行高、书签和定位只需要 ID。已经翻过的页保留紧凑副本，回滑可以同步还原海报，无需再请求目录
export class CatalogItems {
  private readonly starts: number[] = []
  private readonly decoded = new Map<number, CatalogItem[]>()
  readonly length: number

  private constructor(private readonly blocks: Block[]) {
    let count = 0
    for (const block of blocks) {
      this.starts.push(count)
      count += block.ids.length
    }
    this.length = count
  }

  static from(items: CatalogItem[]): CatalogItems {
    return new CatalogItems(splitBlocks(items))
  }

  compact(): (() => void) | undefined {
    if (this.length < COMPRESSION_START) return
    const pending = this.blocks.filter(block => Array.isArray(block.data))
    let job = 0
    const idle = typeof window.requestIdleCallback === 'function'
    void loadCompressor().then(compress => {
      if (!compress || !pending.length) return
      const schedule = (): void => {
        job = idle ? window.requestIdleCallback(step, { timeout: 250 }) : window.setTimeout(step, 16)
      }
      const step = (): void => {
        const block = pending.pop()
        if (block && Array.isArray(block.data)) block.data = compress(block.data)
        if (pending.length) schedule()
      }
      schedule()
    })
    return () => {
      pending.length = 0
      if (idle) window.cancelIdleCallback(job)
      else window.clearTimeout(job)
    }
  }

  private blockAt(index: number): number {
    let lo = 0, hi = this.blocks.length - 1
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (this.starts[mid] <= index) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  private unpack(block: number): CatalogItem[] {
    const data = this.blocks[block].data
    if (Array.isArray(data)) return data
    const cached = this.decoded.get(block)
    if (cached) return cached
    const items = data()
    this.decoded.set(block, items)
    if (this.decoded.size > DECODED_BLOCKS) this.decoded.delete(this.decoded.keys().next().value!)
    return items
  }

  idAt(index: number): number {
    const block = this.blockAt(index)
    return this.blocks[block].ids[index - this.starts[block]]
  }

  indexOf(id: number): number {
    for (let block = 0; block < this.blocks.length; block++) {
      const local = this.blocks[block].ids.indexOf(id)
      if (local >= 0) return this.starts[block] + local
    }
    return -1
  }

  slice(start: number, end: number): CatalogItem[] {
    const items: CatalogItem[] = []
    for (let block = this.blockAt(start); block < this.blocks.length && this.starts[block] < end; block++) {
      const offset = this.starts[block]
      items.push(...this.unpack(block).slice(Math.max(0, start - offset), end - offset))
    }
    return items
  }

  firstCovers(): CatalogItem[] {
    const covers: CatalogItem[] = []
    for (let block = 0; block < this.blocks.length; block++) {
      if (!this.blocks[block].hasCover) continue
      for (const item of this.unpack(block)) {
        if (item.cover) covers.push(item)
        if (covers.length === 3) return covers
      }
    }
    return covers
  }

  extend(items: CatalogItem[], direction: 'before' | 'after'): CatalogItems {
    // 目录排序可能在两次翻页间变化。只为新一批建去重集合，不复制整段历史的条目或 ID
    const fresh = new Set(items.map(item => item.bgmId))
    for (const block of this.blocks) {
      for (const id of block.ids) fresh.delete(id)
    }
    const added = splitBlocks(items.filter(item => fresh.delete(item.bgmId)))
    if (!added.length) return this
    return new CatalogItems(direction === 'before' ? [...added, ...this.blocks] : [...this.blocks, ...added])
  }

  replace(index: number, item: CatalogItem | null): CatalogItems {
    if (index < 0 || index >= this.length) return this
    const block = this.blockAt(index)
    const items = this.unpack(block).slice()
    items.splice(index - this.starts[block], 1, ...(item ? [item] : []))
    const blocks = this.blocks.slice()
    blocks.splice(block, 1, ...splitBlocks(items))
    return new CatalogItems(blocks)
  }
}
