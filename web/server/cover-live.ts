import { db } from './db'

// 仅索引人工引用。触发器和原写入同事务，整包同步、换号和回滚不依赖应用层补记增减量
db.transaction(() => {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cover_live'").get()) return
  db.exec(`
    CREATE TABLE cover_live(uid INTEGER,bid INTEGER,kind TEXT,PRIMARY KEY(uid,bid)) WITHOUT ROWID;
    CREATE TABLE cover_pending(uid INTEGER,bid INTEGER,PRIMARY KEY(uid,bid)) WITHOUT ROWID;
    CREATE TABLE cover_totals(uid INTEGER,kind TEXT,n INTEGER NOT NULL,PRIMARY KEY(uid,kind)) WITHOUT ROWID;
    CREATE TABLE cover_generation(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);
    INSERT INTO cover_generation VALUES(1,0);
    CREATE VIEW cover_refs AS
      SELECT user_id uid,bgm_id bid,'personal' kind FROM tracks
      WHERE cover_mime<>'' OR cover LIKE '/api/tracks/%/cover-file%'
      UNION ALL SELECT 0,bgm_id,'shared' FROM shared_anime_covers
      UNION ALL SELECT 0,bgm_id,'catalog' FROM catalog_override o WHERE cover_mime<>''
      AND NOT EXISTS(SELECT 1 FROM shared_anime_covers s WHERE s.bgm_id=o.bgm_id);
    CREATE TRIGGER cover_live_add AFTER INSERT ON cover_live BEGIN
      INSERT INTO cover_totals VALUES(new.uid,new.kind,1) ON CONFLICT(uid,kind) DO UPDATE SET n=n+1;
    END;
    CREATE TRIGGER cover_live_drop AFTER DELETE ON cover_live BEGIN
      UPDATE cover_totals SET n=n-1 WHERE uid=old.uid AND kind=old.kind;
      DELETE FROM cover_totals WHERE uid=old.uid AND kind=old.kind AND n=0;
    END;
    INSERT INTO cover_live SELECT * FROM cover_refs;
    INSERT INTO cover_pending SELECT uid,bid FROM cover_live;
  `)
  for (const [table, fields] of [
    ['tracks', 'user_id,bgm_id,cover,cover_mime'],
    ['catalog_override', 'bgm_id,cover_mime,cover_url,updated_at'],
    ['shared_anime_covers', 'bgm_id,revision,mime,bytes'],
  ]) {
    const personal = table === 'tracks'
    const uid = (side: string) => (personal ? side + '.user_id' : '0')
    const relevant = (side: string) =>
      personal
        ? `(${side}.cover_mime<>'' OR ${side}.cover LIKE '/api/tracks/%/cover-file%')`
        : table === 'catalog_override'
          ? `(${side}.cover_mime<>'' OR ${side}.cover_url<>'')`
          : '1'
    const sync = (side: string, movedOnly = false) => {
      const moved = movedOnly ? ` AND (old.bgm_id<>new.bgm_id OR ${uid('old')}<>${uid('new')})` : ''
      const where = `uid=${uid(side)} AND bid=${side}.bgm_id${moved}`
      return `
        DELETE FROM cover_live WHERE ${where};
        INSERT INTO cover_live SELECT * FROM cover_refs WHERE ${where};
        INSERT INTO cover_pending SELECT ${uid(side)},${side}.bgm_id WHERE 1${moved} ON CONFLICT DO NOTHING;`
    }
    for (const op of ['insert', 'update', 'delete']) {
      const when = op === 'update' ? relevant('old') + ' OR ' + relevant('new') : relevant(op === 'insert' ? 'new' : 'old')
      db.exec(`CREATE TRIGGER cover_index_${table}_${op} AFTER ${op === 'update' ? 'UPDATE OF ' + fields : op} ON ${table} WHEN ${when} BEGIN
        UPDATE cover_generation SET version=version+1 WHERE id=1;
        ${op === 'insert' ? '' : sync('old', op === 'update')}
        ${op === 'delete' ? '' : sync('new')}
      END;`)
    }
  }
}).immediate()

const version = db.prepare('SELECT version FROM cover_generation WHERE id=1').pluck()
export const generation = () => Number(version.get())
const pending = db.prepare('SELECT 1 FROM cover_pending WHERE uid=? AND bid=?')
export const coverPending = (uid: number, bid: number) => !!pending.get(uid, bid)
const totals = db.prepare<[], { catalog: number; shared: number; personal: number; users: number; pending: number }>(`
 SELECT coalesce(sum(n) FILTER(WHERE kind='catalog'),0) catalog,
 coalesce(sum(n) FILTER(WHERE kind='shared'),0) shared,
 coalesce(sum(n) FILTER(WHERE kind='personal'),0) personal,
 count(*) FILTER(WHERE uid>0) users,(SELECT count(*) FROM cover_pending) pending FROM cover_totals`)
export const liveCounts = () => ({ ...totals.get()!, version: generation() })
