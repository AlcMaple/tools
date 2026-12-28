import { CoverImage } from '../CoverImage'
import { ask } from '../ConfirmAction'
import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { coverImageProps, type Track, type TrackPatch } from '../api'
import { Ic, Spinner } from '../SketchIcon'
import { CatalogDownloadButton } from '../CatalogDialog'
import { ExternalWatchEditButton } from '../CatalogExternalWatch'
import { toast } from '../Toast'
import { isPrivateAnimeId, isSharedAnimeId } from '../../shared/shared-anime'
import { TagInput } from './TagInput'
import { SEASON_MONTHS, addedAtOf, seasonOf, seasonStamp } from './TrackTimeline'
import { SEG_CLS, SEG_ORDER, SHORT_DAY, STATUS_META, USER_TAG_MAX, allTagsOf, tagLimitToast, trackCoverImageProps } from './common'

// ── 编辑弹窗 ───────────────────────────────────────────────────────────────────
// 没有保存按钮 —— 改完即生效。
export function EditModal({
  t,
  ownerId,
  tagChoices = [],
  onPatch,
  onUploadCover,
  onBackfill,
  onPublish,
  onSharedDetails,
  canEditExternalWatch,
  onClose,
}: {
  t: Track
  ownerId: number | undefined
  tagChoices?: readonly string[]
  onPatch: (bgmId: number, p: TrackPatch) => void
  onUploadCover: (bgmId: number, file: File) => Promise<void>
  onBackfill: () => void
  onPublish: () => void
  onSharedDetails: () => void
  canEditExternalWatch: boolean
  onClose: () => void
}): JSX.Element {
  const [totalDraft, setTotalDraft] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [coverEditing, setCoverEditing] = useState(false)
  const [coverUrlDraft, setCoverUrlDraft] = useState('')
  const [coverUploading, setCoverUploading] = useState(false)
  const coverFileRef = useRef<HTMLInputElement>(null)
  const title = t.titleCn || t.title
  const cover = trackCoverImageProps(t, ownerId)
  const initialUrl = cover.src ? new URL(cover.src, location.origin).href : ''
  const openedUrl = useRef('')
  const sub = t.titleCn && t.title !== t.titleCn ? t.title : ''
  // 副标题行只在真有内容时才占位 —— 没有副标题也没有放送日 / 评分,就当这行容器不存在。
  const subLine = [sub, t.airWeekday ? `周${SHORT_DAY[t.airWeekday]}更新` : '', t.score > 0 ? `★ ${t.score.toFixed(1)}` : '']
    .filter(Boolean)
    .join(' · ')

  const canReplace = () => !t.cover || ask('更换个人封面？', `《${title}》原有的追番封面将被替换，不影响其他用户`, '更换封面', false)
  const commitCoverUrl = async (): Promise<void> => {
    if (coverUploading) return
    const v = coverUrlDraft.trim()
    const changed = v && v !== openedUrl.current && v !== initialUrl && v !== t.cover && v !== cover.src
    if (changed) {
      if (!await canReplace()) return
      const input = coverFileRef.current
      const image = new Image()
      const next = coverImageProps(v, t.bgmId)
      if (!next.src || !/^https?:\/\//i.test(v)) {
        toast('请填写有效的图片链接', { err: true })
        return
      }
      setCoverUploading(true)
      try {
        if (next.referrerPolicy) image.referrerPolicy = next.referrerPolicy
        image.src = next.src
        await image.decode()
      } catch {
        if (next.src.startsWith('/api/cover/')) {
          void fetch('/api/catalog/performance', {
            method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cover: `bgm:${t.bgmId}:edit:decode:0:unknown:0` }),
          }).catch(() => undefined)
        }
        if (input?.isConnected) toast('新封面加载失败，已保留原封面', { err: true })
        return
      } finally {
        setCoverUploading(false)
      }
      if (!input?.isConnected) return
    }
    setCoverEditing(false)
    setCoverUrlDraft('')
    if (changed) onPatch(t.bgmId, { cover: v })
  }

  const pickCoverFile = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !await canReplace()) return
    setCoverEditing(false)
    setCoverUploading(true)
    void onUploadCover(t.bgmId, file).finally(() => setCoverUploading(false))
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const added = seasonOf(addedAtOf(t))
  const now = seasonOf(Date.now())
  const moveSeason = (year: number, q: number): void => {
    if (year > now.year || (year === now.year && q > now.q)) return
    if (year === added.year && q === added.q) return
    onPatch(t.bgmId, { createdAt: seasonStamp(year, q) })
    toast(`哼，『${title}』已经挪到 ${year} 年的 ${SEASON_MONTHS[q]} 月番了，别再弄丢啦。`)
  }

  const commitTotal = (): void => {
    // 旧卡片打开期间索引可能已把 25 补成 26；没动过输入框，不把旧值当成手填覆盖回去
    if (totalDraft === null) return
    const raw = totalDraft.trim()
    const n = parseInt(raw, 10)
    // 清空 = 连载中（app 的语义，placeholder 也这么写）
    const total = raw === '' || !Number.isFinite(n) || n <= 0 ? null : n
    if (total !== t.totalEpisodes) onPatch(t.bgmId, { totalEpisodes: total })
    setTotalDraft(null)
  }

  const commitTag = (value: string): void => {
    const v = value.trim()
    if (v && !allTagsOf(t).includes(v)) {
      if (t.userTags.length >= USER_TAG_MAX) tagLimitToast()
      else onPatch(t.bgmId, { userTags: [...t.userTags, v] })
    }
    setAdding(false)
  }

  return (
    <div
      className="dlg-backdrop open"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div role="dialog" aria-modal="true" aria-label="编辑追番" className="dlg">
        <span className="tape tl teal" />
        <button type="button" className="dlg-close" onClick={onClose} aria-label="关闭" title="关闭">
          <Ic name="x" cls="ic" />
        </button>

        <h3 className="dlg-title">{title}</h3>
        {subLine && <p className="dlg-sub">{subLine}</p>}

        <div className="mb16" style={{ display: 'flex', gap: 14 }}>
          <div className="dlg-cover-edit">
            <button
              type="button"
              className="dlg-cover-btn"
              onClick={() => {
                openedUrl.current = initialUrl
                setCoverUrlDraft(initialUrl)
                setCoverEditing((v) => !v)
              }}
              title="点击编辑封面"
              disabled={coverUploading}
            >
              {cover.src ? (
                <CoverImage className="dlg-cover" alt="" {...cover} />
              ) : (
                <span className="dlg-cover dlg-cover-ph">{coverUploading ? <Spinner /> : '＋ 封面'}</span>
              )}
            </button>
            {coverEditing && (
              <div className="dlg-cover-pop">
                <input
                  disabled={coverUploading}
                  value={coverUrlDraft}
                  onChange={(e) => setCoverUrlDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void commitCoverUrl() }
                    if (e.key === 'Escape') { e.stopPropagation(); setCoverEditing(false) }
                  }}
                  placeholder="网图 URL"
                  autoFocus
                />
                <div className="dlg-cover-pop-actions">
                  <button type="button" disabled={coverUploading} onClick={commitCoverUrl}>确定</button>
                  <button type="button" disabled={coverUploading} onClick={() => coverFileRef.current?.click()}>本地上传</button>
                </div>
                <input
                  ref={coverFileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    void pickCoverFile(e)
                  }}
                />
              </div>
            )}
          </div>
          <div className="field" style={{ flex: 1, minWidth: 0 }}>
            <span className="field-label">状态</span>
            <div className="status-seg" style={{ marginLeft: 0 }} role="group" aria-label="追番状态">
              {SEG_ORDER.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`seg-btn${t.status === s ? ' on' : ''}`}
                  data-status={SEG_CLS[s]}
                  aria-pressed={t.status === s}
                  onClick={() => onPatch(t.bgmId, { status: s })}
                >
                  {STATUS_META.find((m) => m.key === s)?.label}
                </button>
              ))}
            </div>
            {isPrivateAnimeId(t.bgmId)
              ? <div className="track-edit-resources">
                  <button className="btn btn-sm btn-ghost edit-backfill" type="button" onClick={onBackfill}><Ic name="refresh" cls="ic ic-sm" />回填 BGM</button>
                  <button className="btn btn-sm" type="button" onClick={onPublish}>补充公开资料</button>
                </div>
              : <div className="track-edit-resources">
                  {!t.downloadBlocked && <CatalogDownloadButton id={t.bgmId} title={title} />}
                  {isSharedAnimeId(t.bgmId) && <button type="button" className="btn btn-sm" onClick={onSharedDetails}>作品资料</button>}
                  {canEditExternalWatch && t.bgmId > 0 && <ExternalWatchEditButton bgmId={t.bgmId} title={title} />}
                </div>}
          </div>
        </div>

        <div className="field mb16">
          <span className="field-label">记在哪一季</span>
          <div className="ep-ctrl season-ctrl">
            <div className="stepper">
              <button type="button" className="ep-minus" aria-label="往前一年" onClick={() => moveSeason(added.year - 1, added.q)}>
                <Ic name="minus" cls="ic ic-sm" />
              </button>
              <span className="ep-num">{added.year}</span>
              <button
                type="button"
                className="ep-plus"
                aria-label="往后一年"
                disabled={added.year >= now.year}
                onClick={() => moveSeason(added.year + 1, Math.min(added.q, added.year + 1 === now.year ? now.q : 3))}
              >
                <Ic name="plus" cls="ic ic-sm" />
              </button>
            </div>
            <div className="status-seg season-seg" style={{ marginLeft: 0 }} role="group" aria-label="归入季度">
              {SEASON_MONTHS.map((m, q) => (
                <button
                  key={m}
                  type="button"
                  className={`seg-btn${added.q === q ? ' on' : ''}`}
                  aria-pressed={added.q === q}
                  disabled={added.year === now.year && q > now.q}
                  onClick={() => moveSeason(added.year, q)}
                >
                  {m}月
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="field mb16">
          <span className="field-label">进度</span>
          <div className="ep-ctrl">
            <div className="stepper">
              <button
                type="button"
                className="ep-minus"
                aria-label="减一集"
                disabled={t.episode <= 0}
                onClick={() => onPatch(t.bgmId, { episode: Math.max(0, t.episode - 1) })}
              >
                <Ic name="minus" cls="ic ic-sm" />
              </button>
              <span className="ep-num">{t.totalEpisodes === 0 ? '无正篇' : `EP ${t.episode}`}</span>
              <button
                type="button"
                className="ep-plus"
                aria-label="加一集"
                disabled={t.totalEpisodes != null && t.episode >= t.totalEpisodes}
                onClick={() =>
                  onPatch(t.bgmId, { episode: t.episode + 1, ...(t.status === 'plan' ? { status: 'watching' as const } : {}) })
                }
              >
                <Ic name="plus" cls="ic ic-sm" />
              </button>
            </div>
            <span className="field-row" style={{ flex: 1 }}>
              <input
                value={totalDraft ?? (t.totalEpisodes != null ? String(t.totalEpisodes) : '')}
                onChange={(e) => setTotalDraft(e.target.value.replace(/[^0-9]/g, ''))}
                onBlur={commitTotal}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitTotal()
                }}
                placeholder="总集数，留空 = 连载中"
                inputMode="numeric"
                maxLength={4}
                style={{ width: '100%', maxWidth: 180 }}
              />
            </span>
          </div>
        </div>

        <div className="field">
          <span className="field-label">{isSharedAnimeId(t.bgmId) ? '公开标签与个人标签' : '类型标签（BGM 的不可改 · 自定义的点一下删）'}</span>
          <div className="tagx-row">
            {t.bgmTags.map((x) => (
              <span key={`b-${x}`} className="tagx" title={isSharedAnimeId(t.bgmId) ? '公开标签' : '来自 Bangumi（不可编辑）'}>
                {x}
              </span>
            ))}
            {t.userTags.map((x) => (
              <span key={`u-${x}`} className="tagx mine" title={`自定义「${x}」（点击移除）`}>
                {x}
                <button type="button" aria-label={`删除标签 ${x}`} onClick={() => onPatch(t.bgmId, { userTags: t.userTags.filter((y) => y !== x) })}>
                  <Ic name="x" cls="ic ic-sm" />
                </button>
              </span>
            ))}
            {adding ? (
              <TagInput choices={tagChoices} excluded={allTagsOf(t)} onCommit={commitTag} onCancel={() => setAdding(false)} />
            ) : (
              <button type="button" className="tagx tagx-add" onClick={() => setAdding(true)}>
                ＋ 标签
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
