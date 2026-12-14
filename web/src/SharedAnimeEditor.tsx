import { ask, discard } from './ConfirmAction'
import { useEffect, useId, useRef, useState } from 'react'
import { SHARED_ANIME_COVER_MAX_BYTES, SHARED_ANIME_COVER_MAX_MB, type SharedAnimeFields } from '../shared/shared-anime'
import { COVER_IMAGE_TYPES } from '../shared/cover-image'
import { fetchSharedAnime, saveSharedAnime, SharedAnimeConflict } from './api'
import { CatalogDialog } from './CatalogDialog'
import { Ic, Spinner } from './SketchIcon'

type Draft = Omit<SharedAnimeFields, 'aliases' | 'tags' | 'episodes'> & { aliases: string; tags: string; episodes: string }
type CoverDraft = { file: File; url: string; state: 'loading' | 'ready' | 'error' }
type Props = { title: string; onClose: () => void } & (
  | { id: number; ownerId: number; onSaved: () => void }
  | { seed: Partial<SharedAnimeFields>; onPublish: (fields: SharedAnimeFields, cover?: File | null) => Promise<void>; onUseExisting: (id: number) => Promise<void> }
)

function draftFor(fields: Partial<SharedAnimeFields>): Draft {
  return { title: fields.title ?? '', originalTitle: fields.originalTitle ?? '', summary: fields.summary ?? '',
    date: fields.date ?? '', endDate: fields.endDate ?? '', episodes: fields.episodes?.toString() ?? '',
    aliases: fields.aliases?.join('\n') ?? '', tags: fields.tags?.join('\n') ?? '' }
}

export function SharedAnimeEditor(props: Props): JSX.Element | null {
  const id = 'id' in props ? props.id : undefined
  const editing = id !== undefined
  const formId = useId()
  const coverInput = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<Draft | null>(() => 'seed' in props ? draftFor(props.seed) : null)
  const baseline = useRef(draft)
  const [savedCover, setSavedCover] = useState('')
  const [coverDraft, setCoverDraft] = useState<CoverDraft | null>()
  const [revision, setRevision] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [existingId, setExistingId] = useState<number>()
  useEffect(() => {
    if (id === undefined) return
    const abort = new AbortController()
    void fetchSharedAnime(id, abort.signal).then(item => {
      if (abort.signal.aborted) return
      baseline.current = draftFor(item)
      setDraft(baseline.current)
      setSavedCover(item.cover)
      setRevision(item.revision)
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : '公开资料读取失败')
    })
    return () => abort.abort()
  }, [id])

  const objectUrl = coverDraft?.url
  useEffect(() => () => { if (objectUrl) URL.revokeObjectURL(objectUrl) }, [objectUrl])
  const coverSrc = objectUrl ?? (coverDraft === null ? '' : savedCover)
  const coverReady = !coverDraft || coverDraft.state === 'ready'
  const coverError = coverDraft?.state === 'error' ? '这张图片无法打开，请更换或移除封面' : ''

  function chooseCover(file: File): void {
    if (file.size > SHARED_ANIME_COVER_MAX_BYTES) { setError(`封面不能超过 ${SHARED_ANIME_COVER_MAX_MB} MB`); return }
    if (file.type && !COVER_IMAGE_TYPES.some(type => type === file.type)) {
      setError('请选择 PNG、JPEG、WebP 或 GIF 图片')
      return
    }
    setError('')
    setCoverDraft({ file, url: URL.createObjectURL(file), state: 'loading' })
  }

  function markCover(state: CoverDraft['state']): void {
    setCoverDraft(current => current && current.url === coverSrc ? { ...current, state } : current)
  }

  async function save(): Promise<void> {
    if (!draft || busy || !coverReady) return
    if (!draft.title.trim() && !draft.originalTitle.trim()) {
      setError('请填写中文名或作品原名')
      return
    }
    const lines = (text: string): string[] => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const fields = { ...draft, episodes: draft.episodes ? Number(draft.episodes) : null, aliases: lines(draft.aliases), tags: lines(draft.tags) }
    const cover = coverDraft === null && savedCover ? null : coverDraft?.file
    const action = 'id' in props ? '更新公开资料' : '发布公开资料'
    const impact = cover === null ? '，并移除原封面' : cover && savedCover ? '，并覆盖原封面' : ''
    if (!await ask(action + '？', `《${draft.title || draft.originalTitle}》的资料将对所有用户更新${impact}`, action, false, '继续编辑')) return
    setBusy(true)
    setError('')
    setExistingId(undefined)
    try {
      if ('id' in props) {
        await saveSharedAnime(props.id, props.ownerId, revision, fields, cover)
        props.onSaved()
      } else await props.onPublish(fields, cover)
      props.onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '资料保存失败')
      if (reason instanceof SharedAnimeConflict) setExistingId(reason.existingId)
    } finally { setBusy(false) }
  }

  async function useExisting(): Promise<void> {
    if (!('onUseExisting' in props) || existingId === undefined || busy) return
    if (!await ask('关联已有条目？', `《${props.title}》将改用已有公开资料，本次未发布的编辑内容将被舍弃`, '关联条目', false, '继续编辑')) return
    setBusy(true)
    setError('')
    try {
      await props.onUseExisting(existingId)
      props.onClose()
    } catch (reason) { setError(reason instanceof Error ? reason.message : '关联已有条目失败') }
    finally { setBusy(false) }
  }

  const change = (field: keyof Draft, value: string): void => {
    setDraft(current => current && { ...current, [field]: value })
    setError('')
    setExistingId(undefined)
  }

  const close = async (): Promise<void> => {
    const dirty = JSON.stringify(draft) !== JSON.stringify(baseline.current) || !!coverDraft || (coverDraft === null && !!savedCover)
    if (!busy && (!dirty || await discard())) props.onClose()
  }
  return <CatalogDialog section={editing ? '编辑公开资料' : '补充公开资料'} title={props.title}
    busy={busy || (!draft && !error)} onClose={() => void close()} closeLabel="取消" actions={<>
      {(error || coverError) && <p className="catalog-details-status" role="alert">{error || coverError}</p>}
      {existingId !== undefined && <button type="button" className="btn" disabled={busy} onClick={() => void useExisting()}>使用已有条目</button>}
      <button type="submit" form={formId} className="btn btn-primary" disabled={busy || !draft || !coverReady}>{busy ? '保存中…' : editing ? '保存资料' : '发布资料'}</button>
    </>}>
    {!draft ? !error && <Spinner size={24} /> : <form id={formId} className="shared-anime-form" onSubmit={event => { event.preventDefault(); void save() }}>
      {!editing && <p className="muted small">发布后，其他用户可以在「加番」和「全部番剧」找到这部番</p>}
      <div className="shared-anime-cover" role="group" aria-labelledby={`${formId}-cover-label`}>
        {coverSrc && !coverError ? <img key={coverSrc} className="dlg-cover shared-anime-cover-thumb" src={coverSrc} alt="公开封面预览"
          onLoad={objectUrl ? () => markCover('ready') : undefined} onError={objectUrl ? () => markCover('error') : undefined} />
          : <span className="dlg-cover dlg-cover-ph shared-anime-cover-thumb" aria-hidden="true"><Ic name="star" cls="ic" /></span>}
        <div className="field">
          <span className="field-label" id={`${formId}-cover-label`}>公开封面（选填）</span>
          <div className="shared-anime-cover-actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => coverInput.current?.click()}>{coverSrc ? '更换封面' : '选择图片'}</button>
            {coverSrc && <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => { setCoverDraft(null); setError('') }}>移除封面</button>}
          </div>
          <p className="muted small">这张图片会和作品一起公开，最大 {SHARED_ANIME_COVER_MAX_MB} MB</p>
          <input ref={coverInput} type="file" hidden aria-label="公开封面" accept={COVER_IMAGE_TYPES.join(',')} disabled={busy} onChange={event => {
            const [file] = event.currentTarget.files ?? []
            event.currentTarget.value = ''
            if (file) chooseCover(file)
          }} />
        </div>
      </div>
      <div className="shared-anime-names">
        <label className="field">
          <span className="field-label">中文名</span>
          <span className="field-row"><input aria-describedby={`${formId}-name-hint`} placeholder="如 FX战士久留美" maxLength={200} value={draft.title} disabled={busy} onChange={e => change('title', e.target.value)} /></span>
        </label>
        <label className="field">
          <span className="field-label">作品原名</span>
          <span className="field-row"><input aria-describedby={`${formId}-name-hint`} placeholder="如 FX戦士くるみちゃん" maxLength={200} value={draft.originalTitle} disabled={busy} onChange={e => change('originalTitle', e.target.value)} /></span>
        </label>
        <p className="shared-anime-name-hint muted small" id={`${formId}-name-hint`}>至少填一项，作品原名请用原语言</p>
      </div>
      <label className="field"><span className="field-label" id={`${formId}-summary`}>简介</span><textarea aria-labelledby={`${formId}-summary`} required rows={3} maxLength={4000} value={draft.summary} disabled={busy} onChange={e => change('summary', e.target.value)} /></label>
      <div className="shared-anime-fields">
        <label className="field"><span className="field-label">首播日期</span><span className="field-row"><input placeholder="如 1985" maxLength={10} value={draft.date} disabled={busy} onChange={e => change('date', e.target.value)} /></span></label>
        <label className="field"><span className="field-label">完结日期</span><span className="field-row"><input placeholder="年-月-日" maxLength={10} value={draft.endDate} disabled={busy} onChange={e => change('endDate', e.target.value)} /></span></label>
        <label className="field"><span className="field-label">总集数</span><span className="field-row"><input type="number" min={1} max={10000} placeholder="未知可留空" value={draft.episodes} disabled={busy} onChange={e => change('episodes', e.target.value)} /></span></label>
      </div>
      <div className="shared-anime-lists">
        <label className="field"><span className="field-label" id={`${formId}-aliases`}>别名</span><textarea aria-labelledby={`${formId}-aliases`} rows={2} placeholder="每行一个" value={draft.aliases} disabled={busy} onChange={e => change('aliases', e.target.value)} /></label>
        <label className="field">
          <span className="field-label" id={`${formId}-tags`}>公开标签</span>
          <textarea aria-labelledby={`${formId}-tags`} aria-describedby={`${formId}-tag-hint`} rows={2} value={draft.tags} disabled={busy} onChange={e => change('tags', e.target.value)} />
          <span className="muted small" id={`${formId}-tag-hint`}>每行一个，如 TV、漫改、悬疑</span>
        </label>
      </div>
    </form>}
  </CatalogDialog>
}
