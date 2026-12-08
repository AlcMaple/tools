import { createHash } from 'node:crypto'
import { db } from './db'
import {
  asLibraryRow, DESKTOP_COLLECTIONS, desktopKey,
  type DesktopCollection, type Library, type LibraryTombstones, type PrivateLibraryChange,
} from '../shared/desktop-library'

db.exec(`
  CREATE TABLE IF NOT EXISTS desktop_library (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    collection TEXT NOT NULL,
    item_key TEXT NOT NULL,
    value TEXT,
    PRIMARY KEY (user_id, collection, item_key)
  );
  CREATE TABLE IF NOT EXISTS desktop_library_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS desktop_library_receipts (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    PRIMARY KEY (user_id, batch_id)
  );
  CREATE TABLE IF NOT EXISTS desktop_library_track_deletes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bgm_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, bgm_id)
  );
  CREATE TRIGGER IF NOT EXISTS desktop_library_track_deleted AFTER DELETE ON tracks
  WHEN EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id)
  BEGIN
    INSERT OR IGNORE INTO desktop_library_track_deletes VALUES (OLD.user_id, OLD.bgm_id);
  END;
  CREATE TRIGGER IF NOT EXISTS desktop_library_track_inserted AFTER INSERT ON tracks
  BEGIN
    DELETE FROM desktop_library_track_deletes WHERE user_id = NEW.user_id AND bgm_id = NEW.bgm_id;
  END;
  CREATE TRIGGER IF NOT EXISTS desktop_library_track_rekeyed AFTER UPDATE OF bgm_id ON tracks
  WHEN OLD.bgm_id <> NEW.bgm_id
  BEGIN
    INSERT OR IGNORE INTO desktop_library_track_deletes VALUES (OLD.user_id, OLD.bgm_id);
    DELETE FROM desktop_library_track_deletes WHERE user_id = NEW.user_id AND bgm_id = NEW.bgm_id;
  END;
  CREATE TABLE IF NOT EXISTS desktop_library_images (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY (user_id, name)
  );
`)

const accounts = db.prepare<[number]>('SELECT 1 FROM desktop_library_accounts WHERE user_id = ?')
const enable = db.prepare<[number]>('INSERT OR IGNORE INTO desktop_library_accounts VALUES (?)')
const allRows = db.prepare<[number]>('SELECT collection, item_key, value FROM desktop_library WHERE user_id = ? ORDER BY rowid')
const deletes = db.prepare<[number]>('SELECT bgm_id FROM desktop_library_track_deletes WHERE user_id = ?')
const put = db.prepare<[number, string, string, string | null]>(`
  INSERT INTO desktop_library VALUES (?, ?, ?, ?)
  ON CONFLICT(user_id, collection, item_key) DO UPDATE SET value = excluded.value
`)
const receipt = db.prepare<[number, string]>('SELECT digest FROM desktop_library_receipts WHERE user_id = ? AND batch_id = ?')
const writeReceipt = db.prepare<[number, string, string]>('INSERT INTO desktop_library_receipts VALUES (?, ?, ?)')
const image = db.prepare<[number, string]>('SELECT bytes FROM desktop_library_images WHERE user_id = ? AND name = ?')
const imagesFor = db.prepare<[number]>('SELECT name FROM desktop_library_images WHERE user_id = ?')
const putImage = db.prepare<[number, string, Buffer]>('INSERT OR IGNORE INTO desktop_library_images VALUES (?, ?, ?)')

export const desktopLibraryEnabled = (uid: number): boolean => !!accounts.get(uid)

export function readDesktopLibrary(uid: number) {
  const privateData: Library = {}
  const tombstones: LibraryTombstones = { tracks: deletes.all(uid).map(row => String((row as { bgm_id: number }).bgm_id)) }
  for (const row of allRows.all(uid) as { collection: DesktopCollection; item_key: string; value: string | null }[]) {
    if (row.value === null) (tombstones[row.collection] ??= []).push(row.item_key)
    else (privateData[row.collection] ??= Object.create(null))[row.item_key] = JSON.parse(row.value)
  }
  const images = (imagesFor.all(uid) as { name: string }[]).map(row => row.name)
  return { privateData, tombstones, images, enabled: desktopLibraryEnabled(uid) }
}

export function parsePrivateLibrary(value: unknown): PrivateLibraryChange[] | undefined {
  if (!Array.isArray(value) || value.length > 20_000) return undefined
  const seen = new Set<string>()
  const changes: PrivateLibraryChange[] = []
  for (const entry of value) {
    const row = asLibraryRow(entry)
    if (!row || typeof row.id !== 'string' || !desktopKey.test(row.id) || typeof row.collection !== 'string') return undefined
    const collection = DESKTOP_COLLECTIONS.find(name => name === row.collection)
    const record = row.value === null ? null : asLibraryRow(row.value)
    if (!collection || record === undefined || (record && JSON.stringify(record).length > 1000_000)) return undefined
    const key = `${collection}:${row.id}`
    if (seen.has(key)) return undefined
    seen.add(key)
    changes.push({ collection, id: row.id, value: record })
  }
  return changes
}

export function checkDesktopReceipt(uid: number, id: string, digest: string): 'missing' | 'match' | 'different' {
  const saved = receipt.get(uid, id) as { digest: string } | undefined
  return !saved ? 'missing' : saved.digest === digest ? 'match' : 'different'
}

export function saveDesktopLibrary(uid: number, batch: string, digest: string, changes: PrivateLibraryChange[]): void {
  for (const change of changes) put.run(uid, change.collection, change.id, change.value === null ? null : JSON.stringify(change.value))
  enable.run(uid)
  writeReceipt.run(uid, batch, digest)
}

export const readDesktopImage = (uid: number, name: string): Buffer | undefined =>
  (image.get(uid, name) as { bytes: Buffer } | undefined)?.bytes

export function writeDesktopImage(uid: number, name: string, bytes: Buffer): boolean {
  if (createHash('sha1').update(bytes).digest('hex') !== name.split('.')[0]) return false
  putImage.run(uid, name, bytes)
  return true
}
