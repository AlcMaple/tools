import { constants, type BigIntStats } from 'node:fs'
import { open, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { CoverRow } from '../shared/cover-check'
import { db } from './db'
import { coversDir } from './data-dir'
import { catalogCoversDir } from './bgm/catalog'

export type CoverKey = { uid: number; bid: number }

const blob = db.prepare<[number], { bytes: Buffer }>('SELECT bytes FROM shared_anime_covers WHERE bgm_id=?')
export const diskPath = (r: CoverKey) => (r.uid ? join(coversDir, r.uid + '_' + r.bid) : join(catalogCoversDir, String(r.bid)))
export function stampOf(st: BigIntStats) {
  return st.isFile() ? [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':') : ''
}

export async function fingerprint(r: CoverRow) {
  if (r.blob) return 'database'
  try {
    return stampOf(await lstat(diskPath(r), { bigint: true }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[cover-check] stat', r.uid, r.bid, error)
    return ''
  }
}
export async function bytesFor(r: CoverKey, shared: boolean) {
  if (shared) return blob.get(r.bid)?.bytes
  const path = diskPath(r)
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await f.stat()
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw Error('invalid file')
    return await f.readFile()
  } finally {
    await f.close()
  }
}
