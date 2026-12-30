import { readdir } from 'node:fs/promises'
import { bytesFor, fingerprint, type CoverKey as Key } from './cover-files'
import { setTimeout as pause } from 'node:timers/promises'
import sharp from 'sharp'
import { db } from './db'
import { coversDir } from './data-dir'
import { localCoverPreview } from './bgm/cover-proxy'
import { cachedDefaultCoverPath, cachedSubjectCoverPath, catalogCoversDir, getCatalogItem } from './bgm/catalog'
import { digest } from './cover-journal'
import { hasActiveCoverWrite } from './cover-file-lock'
import { bgmDisplayPath, sniffCoverMime } from '../shared/cover-image'
import { coverIssue, type CoverRow, type CoverCounts, type CoverStatus, type CoverPage, type CoverDetail } from '../shared/cover-check'
import { trackInternals, type TrackRow } from './tracks'
import { liveCounts, generation } from './cover-live'
import { recordAdminAction } from './admin-audit'
import { recordedMime, reviewCover } from './cover-actions'
import { findSharedAnime } from './shared-anime'

const key = (r: Key) => r.uid + ':' + r.bid
const identity = (uid: number, bid: number) => ({ uid, bid })
const saved = db.prepare('SELECT report FROM cover_check WHERE id=1').pluck()
const revision = db.prepare('SELECT coalesce(max(seq),0) FROM cover_events').pluck()
const epoch = () => Number(revision.get())
const report = (): CoverStatus['report'] => {
  const json = saved.get() as string | undefined
  return json ? JSON.parse(json) : undefined
}
let progress: CoverStatus['progress']
const lastFailure = db.prepare('SELECT report FROM cover_check WHERE id=2').pluck()
const saveFailure = db.prepare('INSERT OR REPLACE INTO cover_check VALUES(2,?)')
let failure = String(lastFailure.get() || '')
export const status = (): CoverStatus => ({ live: liveCounts(), report: report(), progress, error: failure })

async function inspect(r: CoverRow) {
  let bytes: Buffer | undefined
  try {
    bytes = await bytesFor(r, !!r.blob)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[cover-check]', key(r), error)
      r.issues.push('无法读取或文件过大')
      return
    }
  }
  if (!bytes) {
    r.missing = true
    r.issues.push('缺失图片')
    return
  }
  r.size = bytes.length
  if (!bytes.length) {
    r.issues.push('空文件')
    return
  }
  r.sha = digest(bytes)
  if (r.trusted && r.trusted !== r.sha) r.issues.push(coverIssue.content)
  const mime = sniffCoverMime(bytes)
  if (r.mime && mime !== r.mime) {
    r.recordedMime = r.mime
    r.issues.push(coverIssue.format)
  }
  r.mime = mime
  try {
    if (!mime) throw Error('unsupported format')
    const image = sharp(bytes, { animated: true, failOn: 'warning', limitInputPixels: 32000000 })
    const meta = await image.metadata()
    await image.raw().toBuffer()
    r.dimensions = meta.width + ' × ' + (meta.pageHeight || meta.height)
  } catch (error) {
    console.warn('[cover-check] 解码失败', key(r), error)
    r.issues.push('图片损坏或超出解码限制')
  }
  if (!r.issues.length) {
    r.trusted = r.sha
    r.trustedSize = r.size
  }
}

type RecordInfo = Key & { title: string; mime: string; ref: string; shared: number }
const records = db.prepare<[], RecordInfo>(`
 SELECT user_id uid,bgm_id bid,coalesce(nullif(title_cn,''),title) title,cover_mime mime,cover ref,0 shared
 FROM tracks WHERE cover_mime<>'' OR cover LIKE '/api/tracks/%/cover-file%'
 UNION ALL SELECT 0,bgm_id,coalesce(name_cn,''),cover_mime,cover_url,0 FROM catalog_override WHERE cover_mime<>'' OR cover_url<>''
 UNION ALL SELECT 0,c.bgm_id,coalesce(nullif(a.name_cn,''),a.name,''),c.mime,'',1
 FROM shared_anime_covers c LEFT JOIN shared_anime a USING(bgm_id)`)
const lastEvents = db.prepare<[], Key & { title: string; sha: string | null; size: number; at: number; uploaded: number }>(`
 SELECT e.*, t.uploaded FROM cover_events e JOIN
 (SELECT max(seq) seq,min(CASE WHEN action IN ('上传个人封面','上传全站封面','上传公开封面','发布公开条目') THEN at END) uploaded
  FROM cover_events GROUP BY uid,bid) t USING(seq)`)
const inventory = db.prepare<[], { payload: string }>('SELECT payload FROM cover_inventory')
const put = db.prepare('INSERT OR REPLACE INTO cover_inventory VALUES(?,?,?,?,?,?,?,?,?)')
const names = db.prepare<[], { id: number; username: string }>('SELECT id,username FROM users')
const blank = (previous?: number): CoverCounts => ({
  total: 0,
  healthy: 0,
  bad: 0,
  missing: 0,
  size: 0,
  previous,
  added: 0,
  replaced: 0,
  removed: 0,
  lost: 0,
})
const empty = (k: Key): CoverRow => ({
  uid: k.uid,
  bid: k.bid,
  title: '',
  name: '',
  source: '',
  expected: false,
  missing: false,
  mime: '',
  size: 0,
  dimensions: '',
  issues: [],
  change: '',
})

async function scan(full: boolean) {
  const version = generation()
  const pending = new Set(db.prepare<[], Key>('SELECT * FROM cover_pending').all().map(key))
  let reused = 0,
    checked = 0
  const now = Date.now()
  const day = 86400000
  const dirty = () => generation() !== version || epoch() !== start
  const start = epoch()
  const prev = report()
  const global = blank(prev?.global.total),
    personal = blank(prev?.personal.total)
  const users = new Set<number>()
  const owners = new Map(names.all().map((u) => [u.id, u.username]))
  const previous = new Map(
    inventory.all().map(({ payload }) => {
      const row: CoverRow = JSON.parse(payload)
      return [key(row), row]
    }),
  )
  const events = new Map(lastEvents.all().map((e) => [key(e), e]))
  const dbRows = records.all()
  const refs = new Map(dbRows.map((r) => [key(r), r]))
  const files = new Map<string, Key>()
  for (const dir of [coversDir, catalogCoversDir]) {
    for (const file of await readdir(dir)) {
      const match = (dir === coversDir ? /^([1-9]\d*)_(-?\d+)$/ : /^()(-?\d+)$/).exec(file)
      if (!match) continue
      const r = identity(Number(match[1]), Number(match[2]))
      if (!Number.isSafeInteger(r.uid) || !Number.isSafeInteger(r.bid) || String(r.bid) !== match[2]) continue
      files.set(key(r), r)
    }
  }
  const ids = new Set([...refs.keys(), ...files.keys(), ...events.keys(), ...previous.keys()])
  const rows: CoverRow[] = []
  let legacy = 0
  progress = { done: 0, total: ids.size }
  for (const id of ids) {
    const old = previous.get(id),
      event = events.get(id),
      ref = refs.get(id)
    const r = empty(ref ?? files.get(id) ?? event ?? old!)
    const stats = r.uid ? personal : global
    if (progress.done++ % 32 === 0) await pause(4)
    if (hasActiveCoverWrite(r.bid) || dirty()) throw Error('检查期间封面有改动，请重新检查')
    r.title = ref?.title || event?.title || old?.title || ''
    if (!r.uid && !ref?.shared && old?.title && !pending.has(id) && !full) r.title = ref?.title || old.title
    else if (!r.uid && !ref?.shared) {
      const item = getCatalogItem(r.bid)
      r.title = item?.nameCn || item?.name || r.title
    }
    if (r.uid && !ref) {
      const live = track.get(r.uid, r.bid)
      r.title = live?.title_cn || live?.title || r.title
    }
    r.name = owners.get(r.uid) || old?.name || ''
    r.blob = !!ref?.shared
    r.mime = ref?.mime || ''
    r.changed = event?.at
    r.uploaded = event?.uploaded
    r.trusted = event ? (event.sha ?? undefined) : old?.trusted
    r.trustedSize = event ? (event.size ?? undefined) : old?.trustedSize
    r.expected = !!(ref && (r.uid || ref.mime || ref.shared))
    r.source = r.expected ? (r.uid ? '个人封面' : r.blob ? '公开条目' : '全站封面') : ref ? '历史外链' : '已移除'
    if (ref && !r.expected) legacy++
    r.absent = !r.expected && !!(r.trusted || (!event && (old?.expected || old?.absent)))
    if (r.expected && event?.sha === null) r.issues.push(coverIssue.returned)
    if (r.absent) r.issues.push(coverIssue.absent)
    if (files.has(id) && !r.expected) r.issues.push(coverIssue.orphan)
    if (r.blob && files.has(id)) r.issues.push('目录和公开条目重复')
    if (r.uid && !owners.has(r.uid) && (r.expected || files.has(id))) r.issues.push('所属用户不存在')
    if (r.uid && ref && (ref.ref !== trackInternals.coverSentinel(r.bid) || !ref.mime)) r.issues.push(coverIssue.link)
    if (r.blob && !r.mime) r.issues.push(coverIssue.noMime)
    if (r.blob && !ref?.title) r.issues.push('公开条目关联异常')
    if (r.expected || files.has(id)) {
      r.stamp = await fingerprint(r)
      // 首次检查的图片可能同一天入库，用归属分桶错开每月复核；非正常记录始终重读
      const bucket = Math.abs(Math.imul(r.bid, 31) + r.uid) % 30
      const due =
        !old?.verified ||
        now - old.verified >= 30 * day ||
        (Math.floor((now + 8 * 3600000) / day) % 30 === bucket && now - old.verified > day)
      if (
        !full &&
        !due &&
        !pending.has(id) &&
        r.stamp &&
        old?.stamp === r.stamp &&
        old.sha &&
        !old.issues.length &&
        !r.issues.length &&
        r.mime === old.mime &&
        r.trusted === old.sha
      ) {
        r.sha = old.sha
        r.size = old.size
        r.dimensions = old.dimensions
        r.verified = old.verified
        reused++
      } else {
        await inspect(r)
        checked++
        r.verified = now
        if (checked % 5 === 0) await pause(5)
      }
    } else if (r.absent) r.missing = true
    if (!r.expected && !event && !ref && !r.issues.length) continue
    if (!r.expected && event?.sha === null && files.has(id)) r.issues.push(coverIssue.residual)
    if (r.issues.length) {
      stats.bad++
      r.found = old?.found || Date.now()
      if (r.missing) stats.missing++
    }
    if (r.expected) {
      stats.total++
      if (!r.issues.length) stats.healthy++
      if (r.uid) users.add(r.uid)
    }
    stats.size += r.size
    if (prev) {
      if (r.missing || r.absent) {
        stats.lost++
        r.change = '异常消失'
      } else if (r.expected && !old?.expected) {
        stats.added++
        r.change = '新增'
      } else if (!r.expected && old?.expected) {
        stats.removed++
        r.change = '正常移除'
      } else if (r.expected && old?.sha && r.sha && old.sha !== r.sha) {
        stats.replaced++
        r.change = '内容变化'
      }
    }
    rows.push(r)
  }
  const changes = rows.flatMap((r) => {
    const payload = JSON.stringify(r)
    const prior = previous.get(key(r))
    previous.delete(key(r))
    return prior && JSON.stringify(prior) === payload ? [] : [{ r, payload }]
  })
  // 检查期间的读不占用写事务；有交错写入时整轮作废，不发布混合代次
  db.transaction(() => {
    if (dirty() || rows.some((r) => hasActiveCoverWrite(r.bid))) throw Error('检查期间封面有改动，请重新检查')
    db.prepare('DELETE FROM cover_check WHERE id=2').run()
    db.prepare('DELETE FROM cover_pending').run()
    const drop = db.prepare('DELETE FROM cover_inventory WHERE uid=? AND bid=?')
    for (const r of previous.values()) drop.run(r.uid, r.bid)
    for (const { r, payload } of changes)
      put.run(r.uid, r.bid, r.title, r.name, +r.expected, +!!r.issues.length, +r.missing, r.size, payload)
    db.prepare('INSERT OR REPLACE INTO cover_check VALUES(1,?)').run(
      JSON.stringify({ global, personal, users: users.size, at: Date.now(), legacy, reused, checked }),
    )
  }).immediate()
}

export function startCheck(full = false) {
  if (progress) return
  saveFailure.run('上次检查中断，请重新检查')
  progress = { done: 0, total: 0 }
  failure = ''
  void scan(full)
    .catch((error) => {
      console.error('[cover-check]', error)
      failure = error instanceof Error && error.message.startsWith('检查期间') ? error.message : '检查失败，保留上次结果'
      try {
        saveFailure.run(failure)
      } catch (cause) {
        console.error('[cover-check] 保存失败状态出错', cause)
      }
    })
    .finally(() => {
      progress = undefined
    })
}

// 北京时间 04:00 即 UTC 前一天 20:00，服务器时区不参与计算
export function nextCheckDelay(now: number) {
  const day = 86400000
  return day - ((now + 4 * 3600000) % day)
}
export function scheduleCoverCheck() {
  const delay = nextCheckDelay(Date.now())
  setTimeout(() => {
    try {
      startCheck()
    } catch (error) {
      console.error('[cover-check] 夜间检查启动失败', error)
    }
    scheduleCoverCheck()
  }, delay).unref()
}

const track = db.prepare<[number, number], TrackRow>('SELECT * FROM tracks WHERE user_id=? AND bgm_id=?')
const isBlob = (bid: number) => !!db.prepare('SELECT 1 FROM shared_anime_covers WHERE bgm_id=?').get(bid)
function current(k: Key) {
  const row = k.uid ? track.get(k.uid, k.bid) : undefined
  const cat = db
    .prepare<
      [number],
      { cover_mime: string; cover_url: string }
    >('SELECT cover_mime,cover_url FROM catalog_override WHERE bgm_id=?')
    .get(k.bid)
  const global = isBlob(k.bid) ? '公开条目' : cat?.cover_mime ? '全站封面' : cat?.cover_url ? '历史外链' : '默认封面'
  const ref = row ? trackInternals.displayedCover(row) : ''
  const source = !k.uid
    ? global
    : !row
      ? '追番记录不存在'
      : ref.startsWith('/api/tracks/')
        ? '个人封面'
        : ref.startsWith('/api/catalog/')
          ? global
          : /^https?:\/\//i.test(ref) && !/^https?:\/\/([\w-]+\.)*(bgm\.tv|bangumi\.tv)\//i.test(ref)
            ? '外部链接'
            : ref
              ? '默认封面'
              : '无封面'
  const globalPath = (k.uid ? cachedSubjectCoverPath(k.bid) : cachedDefaultCoverPath(k.bid)) || ''
  const proxyPath = globalPath.startsWith('/api/cover/') ? globalPath.slice(10) : ''
  const localPath = /^https?:\/\/lain\.bgm\.tv\//.test(ref) ? bgmDisplayPath(new URL(ref).pathname) : ''
  return { source, global, tracked: !!row, localPath, proxyPath, globalFile: !!cat?.cover_mime || isBlob(k.bid) }
}

export function list(q: Record<string, string>): CoverPage {
  const page = Math.max(0, Math.min(1000000, Number.parseInt(q.page) || 0))
  const who = (q.who || '').trim().slice(0, 100),
    search = (q.search || '').trim().slice(0, 200)
  const byId = /^#?\d+$/.test(who)
  const userWhere = byId ? 'uid=?' : "(?='' OR instr(lower(name),lower(?))>0)"
  const args = byId ? [Number(who.replace('#', ''))] : [who, who]
  if (q.kind === 'users') {
    const users = db
      .prepare<unknown[], CoverPage['users'][number]>(
        `SELECT * FROM (SELECT t.uid,u.username name,t.n,
      coalesce((SELECT sum(size) FROM cover_inventory i WHERE i.uid=t.uid),0) size,
      coalesce((SELECT sum(bad) FROM cover_inventory i WHERE i.uid=t.uid),0) bad
      FROM cover_totals t JOIN users u ON u.id=t.uid WHERE t.uid>0) WHERE ${userWhere} ORDER BY n DESC,uid LIMIT 21 OFFSET ?`,
      )
      .all(...args, page * 20)
    return { users: users.slice(0, 20), rows: [], more: users.length > 20 }
  }
  const filter =
    q.state === 'bad'
      ? 'bad=1'
      : q.state === 'missing'
        ? 'missing=1'
        : q.state === 'ok'
          ? 'expected=1 AND bad=0'
          : q.state === 'changed'
            ? "json_extract(payload,'$.change')<>''"
            : q.state === 'legacy'
              ? "json_extract(payload,'$.source')='历史外链'"
              : q.state === 'all'
                ? '1'
                : 'expected=1 OR bad=1'
  // 已移除和历史外链不在实时计数里，按来源筛选时也要能找到它们
  const scope =
    q.kind === 'catalog' || q.kind === 'shared'
      ? q.kind === 'shared' ? 'uid=0 AND bid<0' : 'uid=0 AND bid>0'
      : q.kind === 'site'
        ? 'uid=0'
        : q.kind === 'personal' || who
          ? 'uid>0'
          : '1'
  const live = !q.state || q.state === 'all'
  const base = live
    ? `SELECT * FROM cover_inventory i WHERE NOT EXISTS(SELECT 1 FROM cover_pending p WHERE p.uid=i.uid AND p.bid=i.bid)
    UNION ALL SELECT p.uid,p.bid,coalesce(nullif(t.title_cn,''),t.title,nullif(a.name_cn,''),a.name,o.name_cn,
      (SELECT title FROM cover_events e WHERE e.uid=p.uid AND e.bid=p.bid ORDER BY seq DESC LIMIT 1),i.title,''),
      coalesce(u.username,''),l.kind IS NOT NULL,0,0,0,NULL
      FROM cover_pending p LEFT JOIN cover_live l USING(uid,bid) LEFT JOIN cover_inventory i USING(uid,bid)
      LEFT JOIN users u ON u.id=p.uid LEFT JOIN tracks t ON t.user_id=p.uid AND t.bgm_id=p.bid
      LEFT JOIN shared_anime a ON p.uid=0 AND a.bgm_id=p.bid LEFT JOIN catalog_override o ON p.uid=0 AND o.bgm_id=p.bid`
    : 'SELECT * FROM cover_inventory'
  const recent =
    q.state === 'all'
      ? ` UNION ALL
    SELECT e.uid,e.bid,e.title,coalesce(u.username,''),0,0,0,0,NULL FROM cover_events e
    LEFT JOIN users u ON u.id=e.uid WHERE e.seq=(SELECT max(x.seq) FROM cover_events x WHERE x.uid=e.uid AND x.bid=e.bid)
    AND NOT EXISTS (SELECT 1 FROM cover_inventory i WHERE i.uid=e.uid AND i.bid=e.bid)
    AND NOT EXISTS (SELECT 1 FROM cover_pending p WHERE p.uid=e.uid AND p.bid=e.bid)
    AND NOT EXISTS (SELECT 1 FROM tracks t WHERE t.user_id=e.uid AND t.bgm_id=e.bid)`
      : ''
  const extra =
    q.state === 'all' && q.kind !== 'site'
      ? ` UNION ALL
    SELECT t.user_id,t.bgm_id,coalesce(nullif(t.title_cn,''),t.title),u.username,0,0,0,0,NULL
    FROM tracks t JOIN users u ON u.id=t.user_id WHERE NOT EXISTS
      (SELECT 1 FROM cover_inventory i WHERE i.uid=t.user_id AND i.bid=t.bgm_id) AND NOT EXISTS(SELECT 1 FROM cover_pending p WHERE p.uid=t.user_id AND p.bid=t.bgm_id)`
      : ''
  const byBid = /^#?-?\d+$/.test(search)
  const titleWhere = byBid ? 'bid=?' : "(?='' OR instr(lower(title),lower(?))>0)"
  // UNION 中的默认条目来自参数而不是表列，不能依赖 SQLite 为文本编号隐式转换类型
  const bid = byBid ? Number(search.replace('#', '')) : 0
  const term = byBid ? [bid] : [search, search]
  // 从未上传过的目录条目不在人工清单里，按编号找默认图时无需展开整份离线索引
  let fallback = ''
  const subject: (string | number)[] = []
  if (q.state === 'all' && !who && q.kind !== 'personal' && bid && Number.isSafeInteger(bid)) {
    const item = bid > 0 ? getCatalogItem(bid) : undefined
    const shared = findSharedAnime(bid)
    if (item || shared) {
      fallback = ` UNION ALL SELECT 0,?,?,'',0,0,0,0,NULL
        WHERE NOT EXISTS(SELECT 1 FROM cover_inventory WHERE uid=0 AND bid=?)
        AND NOT EXISTS(SELECT 1 FROM cover_pending WHERE uid=0 AND bid=?)
        AND NOT EXISTS(SELECT 1 FROM cover_events WHERE uid=0 AND bid=?)`
      subject.push(bid, item?.nameCn || item?.name || shared?.name_cn || shared?.name || '', bid, bid, bid)
    }
  }
  const matches = db
    .prepare<unknown[], Key & { name: string; title: string; expected: number; payload: string | null }>(
      `
    SELECT * FROM (${base} ${extra} ${recent} ${fallback}) WHERE (${filter}) AND ${scope} AND ${userWhere}
    AND ${titleWhere}
    ORDER BY bad DESC,expected DESC,uid,bid LIMIT 21 OFFSET ?`,
    )
    .all(...subject, ...args, ...term, page * 20)
  return {
    users: [],
    more: matches.length > 20,
    rows: matches.slice(0, 20).map((m) => {
      const r: CoverRow = m.payload ? JSON.parse(m.payload) : { ...empty(m), title: m.title, name: m.name }
      // 旧检查只保留了原图格式。尚未复查的变动不能配上新记录，造成跨版本对比
      if (!r.recordedMime && r.issues.includes(coverIssue.format)) r.recordedMime = recordedMime(r)
      if (!m.payload || (!r.expected && r.uid)) r.source = current(r).source
      if (!m.payload && m.expected) {
        r.expected = true
        r.pending = true
        if (!r.title && !r.uid) r.title = getCatalogItem(r.bid)?.nameCn || ''
      }
      return r
    }),
  }
}

export async function detail(k: Key, actor: number): Promise<CoverDetail> {
  if (k.uid) recordAdminAction(actor, 'cover.inspect', k.uid, '用户 #' + k.uid, '封面详情 #' + k.bid)
  const events = db
    .prepare<
      [number, number],
      CoverDetail['events'][number]
    >('SELECT at,actor,action,sha,size,old_sha,old_size FROM cover_events WHERE uid=? AND bid=? ORDER BY seq DESC LIMIT 200')
    .all(k.uid, k.bid)
  let bytes: Buffer | undefined
  try {
    bytes = await bytesFor(k, !k.uid && isBlob(k.bid))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[cover-check] 原图读取失败', key(k), error)
  }
  const review = reviewCover(k, actor, bytes)
  const { localPath, proxyPath, ...info } = current(k)
  const preview = !!localPath && !!(await localCoverPreview(localPath))
  const globalPreview = !!proxyPath && proxyPath !== localPath && !!(await localCoverPreview(proxyPath))
  if (!k.uid) {
    const legacy = db
      .prepare<[string, number], { at: number; actor: number; action: string }>(
        `
      SELECT at,actor_id actor,CASE action WHEN 'cover.upload' THEN '上传' WHEN 'cover.update' THEN '更换' ELSE '移除' END || ' · ' || detail action FROM admin_audit WHERE target_id=? AND action IN ('cover.upload','cover.update','cover.remove')
      AND at<? ORDER BY id DESC LIMIT 100`,
      )
      .all(String(k.bid), events.at(-1)?.at ?? Number.MAX_SAFE_INTEGER)
    for (const e of legacy)
      events.push({ ...e, action: '管理日志 · ' + e.action, sha: null, size: null, old_sha: null, old_size: null })
  }
  return { ...info, events, file: !!bytes?.length, preview, globalPreview, review }
}

export async function picture(k: Key, actor: number, original: boolean, preview: boolean, extra = false) {
  if (k.uid) recordAdminAction(actor, 'cover.inspect', k.uid, '用户 #' + k.uid, (original ? '原图 #' : '缩略图 #') + k.bid)
  if (preview) {
    const info = current(k)
    const path = k.uid ? info.localPath : info.proxyPath
    const local = path && (await localCoverPreview(path))
    return local ? { bytes: local.body, mime: local.contentType } : undefined
  }
  if (extra && (k.uid || !isBlob(k.bid))) return
  const bytes = await bytesFor(k, !extra && !k.uid && isBlob(k.bid))
  const mime = bytes && sniffCoverMime(bytes)
  if (!mime || !bytes) return
  if (original) return { bytes, mime }
  return {
    bytes: await sharp(bytes, { limitInputPixels: 32000000 }).resize(112, 152, { fit: 'inside' }).webp().toBuffer(),
    mime: 'image/webp',
  }
}
