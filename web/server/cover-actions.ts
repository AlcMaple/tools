import { randomUUID } from 'node:crypto'
import { lstatSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { coverIssue, formatName, type CoverAction, type CoverReview, type CoverRow } from '../shared/cover-check'
import { COVER_IMAGE_MAX_BYTES, sniffCoverMime } from '../shared/cover-image'
import { isSharedAnimeId } from '../shared/shared-anime'
import { isAdminUid } from './admin'
import { recordAdminAction } from './admin-audit'
import { openOfflineIndex } from './bgm/anime-index'
import { CatalogEditError, fetchCatalogCoverUrl, getCatalogItem, writeCatalogCoverRecord } from './bgm/catalog'
import { validCover } from './bgm/cover-validation'
import { commitCatalogFile } from './catalog-file'
import { hasActiveCoverWrite, withCoverFileLock } from './cover-file-lock'
import { bytesFor, diskPath, stampOf, type CoverKey } from './cover-files'
import { coverChange, digest } from './cover-journal'
import { coverPending } from './cover-live'
import { db } from './db'
import { findSharedAnime, writeSharedCoverRecord } from './shared-anime'
import { trackInternals, type TrackRow } from './tracks'

const inventory = db.prepare<[number, number], { payload: string }>('SELECT payload FROM cover_inventory WHERE uid=? AND bid=?')
const unfinished = db.prepare('SELECT 1 FROM cover_check WHERE id=2')
const latest = db.prepare('SELECT max(seq) FROM cover_events WHERE uid=? AND bid=?').pluck()
const personal = db.prepare<[number, number], TrackRow>('SELECT * FROM tracks WHERE user_id=? AND bgm_id=?')
const catalog = db.prepare<[number], { cover_url: string; cover_mime: string; updated_at: number }>(
  'SELECT cover_url,cover_mime,updated_at FROM catalog_override WHERE bgm_id=?',
)
const shared = db.prepare<[number], { mime: string; revision: string }>('SELECT mime,revision FROM shared_anime_covers WHERE bgm_id=?')
const adoptable = new Set<string>([
  coverIssue.content, coverIssue.returned, coverIssue.absent, coverIssue.orphan,
  coverIssue.residual, coverIssue.link, coverIssue.noMime,
])
const changed = () => new CatalogEditError('封面或检查结果已变化，请重新检查后再处理', 409, 'COVER_CHANGED')

export function recordedMime(k: CoverKey) {
  if (coverPending(k.uid, k.bid)) return
  return k.uid ? personal.get(k.uid, k.bid)?.cover_mime : shared.get(k.bid)?.mime ?? catalog.get(k.bid)?.cover_mime
}

function snapshot(k: CoverKey, actor: number) {
  const { uid, bid } = k
  const raw = inventory.get(uid, bid)?.payload
  const row: CoverRow | undefined = raw ? JSON.parse(raw) : undefined
  const track = uid ? personal.get(uid, bid) : undefined
  const entry = !uid && isSharedAnimeId(bid) ? findSharedAnime(bid) : undefined
  const blob = !uid ? shared.get(bid) : undefined
  const override = !uid ? catalog.get(bid) : undefined
  const item = !uid && bid > 0 ? getCatalogItem(bid) : undefined
  const kind = uid ? 'personal' : isSharedAnimeId(bid) ? 'shared' : 'catalog'
  const title = track?.title_cn || track?.title || entry?.name_cn || entry?.name || item?.nameCn || item?.name || row?.title || ''
  const mime = track?.cover_mime ?? blob?.mime ?? override?.cover_mime ?? ''
  const url = override?.cover_url || ''
  const st = lstatSync(diskPath(k), { bigint: true, throwIfNoEntry: false })
  const stamp = st ? stampOf(st) : ''
  const bound = !!(entry || item || (track && db.prepare('SELECT 1 FROM users WHERE id=?').get(uid)))
  const linked = !!(mime || blob || track?.cover.startsWith('/api/tracks/'))
  const manual = track && trackInternals.parseExtra(track.extra).catalogCover === false
  const external = !!(track && /^https?:\/\//i.test(track.cover) && !/^https?:\/\/([\w-]+\.)*(bgm\.tv|bangumi\.tv)\//i.test(track.cover))
  const orphan = !!stamp && (!linked || !!blob)
  // 同一番名可同时存在全站图和多份个人图。确认绑定到看到的那一份，不接受客户端指定的路径、链接或格式
  const revision = digest(Buffer.from(JSON.stringify([
    actor, uid, bid, kind, title, bound, raw, stamp, latest.get(uid, bid), override, entry?.revision, blob,
    track && [track.id, track.cover, track.cover_mime, track.cover_revision, track.updated_at],
  ])))
  const review: CoverReview = { kind, revision, verified: row?.verified, actions: [], recordedMime: mime, actualMime: row?.sha ? row.mime : '' }
  const { actions } = review
  const issues = row?.issues ?? []
  const associationConflict = !!(blob && (!entry || override?.cover_mime || url)) || !!(entry && (override?.cover_mime || url))
  if (st && !stamp) {
    review.note = '封面位置不是普通文件，已停止处理'
  } else if (associationConflict) {
    review.note = '同一编号指向了不同的封面来源，请先核对条目归属'
  } else if (coverPending(uid, bid) || unfinished.get() ||
    (blob ? 'database' : stamp) !== (row?.stamp || '')) {
    review.note = '封面有变动，请先完成增量检查'
    review.recheck = true
  } else if (orphan && kind === 'shared') {
    review.extraFile = true
    review.note = blob ? '目录里还有一份未使用的文件，清理后保留公开条目的封面' : '这份目录文件没有关联公开条目'
    actions.push('discard')
  } else {
    const readable = !!(row?.sha && row.mime && row.dimensions && row.size)
    // 索引暂不可用时仍能纠正已经存在的目录记录，但不能凭空创建或接管一条新记录
    const canCorrect = bound || (kind === 'catalog' && bid > 0 && !!override?.cover_mime)
    if (canCorrect && readable && linked && !url && issues.length === 1 && issues[0] === coverIssue.format &&
      row?.mime !== mime && (!row?.recordedMime || row.recordedMime === mime) && (!row?.trusted || row.sha === row.trusted)) {
      actions.push('format')
      review.note = '原图可正常打开，只需修正格式记录'
    } else if (bound && readable && issues.some(issue => adoptable.has(issue)) &&
      issues.every(issue => issue === coverIssue.format || adoptable.has(issue))) {
      actions.push('adopt')
      review.note = orphan ? '文件还在，但当前没有使用它，确认后可重新关联' : '请核对原图，采纳后将以这张图作为今后的检查依据'
    } else if (row?.missing && linked) review.note = '原图缺失，可补传图片或撤下封面'
    else if (row?.absent && !st) {
      review.note = '上次的封面记录已消失，确认移除不会删除追番或作品'
      actions.push('confirm-removed')
    } else if (issues.length && !readable) review.note = '原图未通过检查，请更换图片或移除失效的封面'
    else if (!bound) review.note = uid ? '原追番记录已删除，不能为它添加封面' : '原条目已不在目录中'
    else if (!linked && !url && !external && row && !orphan) review.note = '旧图片未保留，需要时可以重新上传'

    if (url && !mime && !orphan && item) {
      if (URL.canParse(url) && /^https?:\/\//i.test(url)) {
        review.host = new URL(url).hostname
        actions.push('import')
        review.note = '转存后将使用本站保存的图片，不再依赖外链'
      } else review.note = '历史外链地址不完整，请上传图片或恢复默认'
    }
    if (bound) actions.push('upload')
    if (orphan) actions.push('discard')
    else if ((linked || url || external || manual) && (bound || !!override?.cover_mime || !!url)) actions.push('reset')
  }
  return { review, row, track, title, url, blob, linked }
}

export function reviewCover(k: CoverKey, actor: number, bytes?: Buffer): CoverReview {
  const { review, row } = snapshot(k, actor)
  if (bytes) review.actualMime = sniffCoverMime(bytes)
  if (row?.sha && (!bytes || digest(bytes) !== row.sha)) {
    review.actions = []
    review.note = '原图与检查时不同，请先做增量检查'
    review.recheck = true
  }
  if (hasActiveCoverWrite(k.bid)) {
    review.actions = []
    review.note = '正在保存封面，请稍后重新打开'
  }
  return review
}

type Target = ReturnType<typeof snapshot>
type Image = { bytes: Uint8Array; mime: string }
type Actor = { uid: number; tv: number }

async function prepareImage(k: CoverKey, actor: Actor, target: Target, action: CoverAction, file?: File): Promise<Image | undefined> {
  if (action === 'import') return fetchCatalogCoverUrl(k.bid, target.url, actor.uid)
  if (action !== 'format' && action !== 'adopt' && action !== 'upload') return
  if (file && file.size > COVER_IMAGE_MAX_BYTES) throw new CatalogEditError('图片不能超过 4 MB')
  const bytes = file ? new Uint8Array(await file.arrayBuffer()) : await bytesFor(k, !!target.blob).catch(error => {
    if (['ENOENT', 'ELOOP'].includes(error.code)) throw changed()
    throw error
  })
  if (!bytes || (!file && digest(bytes) !== target.row?.sha)) throw changed()
  const mime = sniffCoverMime(bytes)
  if (!mime || !await validCover(bytes, mime))
    throw new CatalogEditError('图片损坏、过大或格式不支持，请选择完整的 PNG、JPEG、WebP 或 GIF 图片')
  return { mime, bytes }
}

function updateTrack(t: TrackRow, mime: string) {
  const cover = mime ? trackInternals.coverSentinel(t.bgm_id) : ''
  // 恢复默认时只撤掉“不要跟随目录”，保留个人进度、标签与其他扩展数据
  const follow = !mime && trackInternals.parseExtra(t.extra).catalogCover === false
  db.prepare(`UPDATE tracks SET cover=?,cover_mime=?,cover_revision='',
    extra=CASE WHEN ? THEN json_remove(extra,'$.catalogCover') ELSE extra END,
    updated_at=max(updated_at+1,?) WHERE user_id=? AND bgm_id=?`).run(cover, mime, +follow, Date.now(), t.user_id, t.bgm_id)
  trackInternals.bumpRev(t.user_id)
}

function describe(action: CoverAction, target: Target, mime: string) {
  switch (action) {
    case 'format': return '修正封面格式：' + formatName(target.review.recordedMime) + ' → ' + formatName(mime)
    case 'adopt': return '采纳当前图片 · ' + formatName(mime)
    case 'import': return '转存历史外链'
    case 'reset': return target.review.kind === 'shared' ? '移除公开封面' : '恢复默认'
    case 'discard': return '清理未引用的封面文件'
    case 'confirm-removed': return '确认封面已移除'
    case 'upload': {
      const label = target.review.kind === 'shared' ? '公开封面' : target.review.kind === 'personal' ? '个人封面' : '全站封面'
      return (target.linked || target.url ? '更换' : '上传') + label
    }
  }
}

export async function resolveCover(k: CoverKey, actor: Actor, revision: string, action: CoverAction, file?: File) {
  const { uid, bid } = k
  const index = openOfflineIndex()
  const assertCurrent = () => {
    if (!isAdminUid(actor.uid) || !db.prepare('SELECT 1 FROM users WHERE id=? AND token_version=?').get(actor.uid, actor.tv))
      throw new CatalogEditError('登录或管理权限已变化，请重新登录后再试', 403)
    const target = snapshot(k, actor.uid)
    if (target.review.revision !== revision || !target.review.actions.includes(action) || index !== openOfflineIndex()) throw changed()
    return target
  }
  if ((action === 'upload') !== !!file) throw new CatalogEditError('只有上传操作可以提交一张图片')
  const target = assertCurrent()
  const image = await prepareImage(k, actor, target, action, file)
  const mime = image?.mime ?? ''
  const label = describe(action, target, mime)
  const path = diskPath(k)
  const replace = action === 'upload' || action === 'import'
  const disk = target.review.kind !== 'shared'
  const tmp = disk && replace ? path + '.' + randomUUID() + '.tmp' : null
  const update = () => {
    // 网络请求与解码都在事务外，落笔前重新校验目标、权限和文件指纹，审计失败也要一起回滚
    const now = assertCurrent()
    if (action !== 'discard' && action !== 'confirm-removed') {
      if (now.track) updateTrack(now.track, mime)
      else if (now.review.kind === 'shared') writeSharedCoverRecord(bid, mime, replace ? image?.bytes : undefined)
      else writeCatalogCoverRecord(actor.uid, bid, mime, action === 'format')
    }
    if (!(action === 'discard' && now.blob))
      coverChange(uid, bid, actor.uid, label, now.title, image?.bytes)
    const source = uid ? '个人封面 · 作品 #' + bid : disk ? '全站封面' : '公开条目'
    recordAdminAction(actor.uid, 'cover.resolve', uid || bid, uid ? '用户 #' + uid : now.title, source + ' · ' + label)
    return true
  }
  const commit = async () => {
    if (action === 'discard' || (disk && (replace || action === 'reset'))) commitCatalogFile(path, tmp, update)
    else db.transaction(update).immediate()
  }
  try {
    if (tmp && image) await writeFile(tmp, image.bytes, { flag: 'wx', mode: 0o600 })
    if (uid) await withCoverFileLock(uid, bid, commit)
    else await commit()
  } finally {
    if (tmp) {
      try { rmSync(tmp, { force: true }) }
      catch (error) { console.warn('[cover-actions] 清理临时文件失败', error) }
    }
  }
  return label
}
