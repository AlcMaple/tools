import { useEffect, useId, useState } from 'react'
import type { SharedAnimeFields } from '../shared/shared-anime'
import { fetchSharedAnime, saveSharedAnime, SharedAnimeConflict } from './api'
import { CatalogDialog } from './CatalogDialog'
import { Spinner } from './SketchIcon'

type Draft = Omit<SharedAnimeFields, 'aliases' | 'tags' | 'episodes'> & { aliases: string; tags: string; episodes: string }
type Props = { title: string; onClose: () => void } & (
  | { id: number; ownerId: number; onSaved: () => void }
  | { seed: Partial<SharedAnimeFields>; onPublish: (fields: SharedAnimeFields) => Promise<void>; onUseExisting: (id: number) => Promise<void> }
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
  const [draft, setDraft] = useState<Draft | null>(() => 'seed' in props ? draftFor(props.seed) : null)
  const [revision, setRevision] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [existingId, setExistingId] = useState<number>()
  useEffect(() => {
    if (id === undefined) return
    const abort = new AbortController()
    void fetchSharedAnime(id, abort.signal).then(item => {
      if (abort.signal.aborted) return
      setDraft(draftFor(item))
      setRevision(item.revision)
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : '公开资料读取失败')
    })
    return () => abort.abort()
  }, [id])

  async function save(): Promise<void> {
    if (!draft || busy) return
    if (!draft.title.trim() && !draft.originalTitle.trim()) {
      setError('请填写中文名或作品原名')
      return
    }
    const lines = (text: string): string[] => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const fields = { ...draft, episodes: draft.episodes ? Number(draft.episodes) : null, aliases: lines(draft.aliases), tags: lines(draft.tags) }
    setBusy(true)
    setError('')
    setExistingId(undefined)
    try {
      if ('id' in props) {
        await saveSharedAnime(props.id, props.ownerId, revision, fields)
        props.onSaved()
      } else await props.onPublish(fields)
      props.onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '资料保存失败')
      if (reason instanceof SharedAnimeConflict) setExistingId(reason.existingId)
    } finally { setBusy(false) }
  }

  async function useExisting(): Promise<void> {
    if (!('onUseExisting' in props) || existingId === undefined || busy) return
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

  return <CatalogDialog section={editing ? '编辑公开资料' : '补充公开资料'} title={props.title}
    busy={busy || (!draft && !error)} onClose={() => { if (!busy) props.onClose() }} closeLabel="取消" actions={<>
      {error && <p className="catalog-details-status" role="alert">{error}</p>}
      {existingId !== undefined && <button type="button" className="btn" disabled={busy} onClick={() => void useExisting()}>使用已有条目</button>}
      <button type="submit" form={formId} className="btn btn-primary" disabled={busy || !draft}>{busy ? '保存中…' : editing ? '保存资料' : '发布资料'}</button>
    </>}>
    {!draft ? !error && <Spinner size={24} /> : <form id={formId} className="shared-anime-form" onSubmit={event => { event.preventDefault(); void save() }}>
      {!editing && <p className="muted small">发布后，其他用户可以在「加番」和「全部番剧」找到这部番</p>}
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
