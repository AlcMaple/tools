import { ask, discard } from './ConfirmAction'
// 全部番剧：管理员手改一张卡的中文名、标签和封面。改动全站共用，不是某个用户自己的追番
import { useLayoutEffect, useRef, useState } from 'react'
import type { CatalogItem } from './api'
import { clearCatalogCover, saveCatalogCoverUrl, saveCatalogText, uploadCatalogCover } from './api'
import { CatalogCover } from './CatalogCover'
import { Ic, Spinner } from './SketchIcon'
import { CatalogExternalWatch, EXTERNAL_WATCH_EDIT_LABEL } from './CatalogExternalWatch'

const splitTags = (raw: string): string[] => raw.split(/[\s,，、]+/).map((t) => t.trim()).filter(Boolean)

const COVER_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

// 网图先由管理员自己的浏览器取：管理员看得到这张图，浏览器就取得到，而服务器未必连得上图片所在网站
// （线上那台连不上百科图床）。不带 Referer 是因为百科图床对外站 Referer 回 403。
// 图床不允许跨域读取、或取到的不是图片时返回 null，改由服务器下载，失败原因以服务器报的为准
async function fetchCoverInBrowser(raw: string): Promise<File | null> {
  if (raw.includes('…') || /%E2%80%A6/i.test(raw)) return null
  try {
    const url = new URL(raw)
    if (url.protocol === 'http:') url.protocol = 'https:'
    const res = await fetch(url, { referrerPolicy: 'no-referrer', credentials: 'omit', signal: AbortSignal.timeout(15_000) })
    if (!res.ok) return null
    const blob = await res.blob()
    return COVER_TYPES.includes(blob.type) ? new File([blob], 'cover', { type: blob.type }) : null
  } catch {
    return null
  }
}

export function CatalogEditDialog({ item, scope, onSaved, onClose }: {
  scope: string
  item: CatalogItem
  onSaved: (item: CatalogItem) => void
  onClose: () => void
}): JSX.Element {
  const [nameCn, setNameCn] = useState(item.nameCn)
  const [tags, setTags] = useState(item.tags.join(' '))
  // null 会移除手动覆盖，未修改的已有自定义字段必须随另一个字段一起保留
  const [resetName, setResetName] = useState(false)
  const [resetTags, setResetTags] = useState(false)
  const [busy, setBusy] = useState<'' | 'text' | 'cover'>('')
  const [error, setError] = useState('')
  const [coverEditing, setCoverEditing] = useState(false)
  const [coverUrlDraft, setCoverUrlDraft] = useState('')
  const externalTrigger = useRef<HTMLButtonElement>(null)
  const [externalEditing, setExternalEditing] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const trigger = document.activeElement
    panel.current?.focus({ preventScroll: true })
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])
  const fileRef = useRef<HTMLInputElement>(null)
  const edited = item.edited ?? { nameCn: false, tags: false, cover: false }

  const title = item.nameCn || item.name
  const initialUrl = item.cover.startsWith('/api/catalog/') ? '' : item.cover
  const urlDirty = coverUrlDraft.trim() !== initialUrl && !!coverUrlDraft.trim()
  const dirty = resetName || resetTags || nameCn !== item.nameCn || tags !== item.tags.join(' ')
  const close = async (): Promise<void> => {
    if (!busy && (!(dirty || urlDirty) || await discard())) onClose()
  }

  const run = async (kind: 'text' | 'cover', task: () => Promise<CatalogItem>, close: boolean, keepUrl = false): Promise<void> => {
    setBusy(kind)
    setError('')
    try {
      const next = await task()
      if (kind === 'cover') {
        setCoverEditing(false)
        if (!keepUrl) setCoverUrlDraft('')
      }
      onSaved(next)
      if (close) onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
    } finally {
      setBusy('')
    }
  }

  const changeCover = async (file?: File): Promise<void> => {
    const url = coverUrlDraft.trim()
    if (busy || (!file && !url)) return
    const action = '更换封面'
    const source = file ? file.name : '这张网图'
    if (item.cover && !await ask(action + '？', `将用「${source}」立即更新《${title}》的全站封面${edited.cover ? '，原自定义封面会被覆盖' : ''}${file && urlDirty ? '，未应用的网图地址将被舍弃' : ''}`, action, false)) return
    await run('cover', async () => {
      const image = file ?? await fetchCoverInBrowser(url)
      return image ? uploadCatalogCover(item.bgmId, image) : saveCatalogCoverUrl(item.bgmId, url)
    }, false, !item.cover && !!file && urlDirty)
  }

  const resetCover = async (): Promise<void> => {
    if (busy || !await ask('恢复默认封面？', `将立即清除《${title}》当前的自定义封面，恢复为默认封面，所有用户都会看到这一变化${urlDirty ? '，未应用的网图地址将被舍弃' : ''}`, '恢复默认封面', false)) return
    await run('cover', () => clearCatalogCover(item.bgmId), false)
  }

  const editTrigger = (content: JSX.Element) => (
    <button type="button" className="dlg-cover-btn" title={item.cover ? '更换封面' : '添加封面'} disabled={!!busy}
      onClick={() => {
        if (!coverEditing && !coverUrlDraft) setCoverUrlDraft(initialUrl)
        setCoverEditing(v => !v)
      }}>{content}</button>
  )

  const save = async (): Promise<void> => {
    const nameChanged = !resetName && nameCn.trim() !== item.nameCn
    const tagList = splitTags(tags)
    const tagsChanged = !resetTags && tagList.join(' ') !== item.tags.join(' ')
    const changes = [
      resetName ? '恢复默认中文名' : nameChanged && (nameCn.trim() ? '更新中文名' : '清空中文名'),
      resetTags ? '恢复默认标签' : tagsChanged && (tagList.length ? '更新标签' : '清空标签'),
    ].filter(Boolean)
    if (busy) return
    if (!changes.length) return close()
    const overwrites = resetName || resetTags || (nameChanged && !!item.nameCn) || (tagsChanged && item.tags.length > 0)
    if ((overwrites || urlDirty) && !await ask('保存卡片修改？', `《${title}》将${changes.join('、')}，所有用户都会看到变化${urlDirty ? '，未应用的网图地址将被舍弃' : ''}`, '保存修改', false, '继续编辑')) return
    await run('text', () => saveCatalogText(item.bgmId, {
      nameCn: resetName ? null : nameChanged || edited.nameCn ? nameCn.trim() : null,
      tags: resetTags ? null : tagsChanged || edited.tags ? tagList : null,
    }), true)
  }

  return (
    <>
    <div className="dlg-backdrop open" onMouseDown={(e) => { if (e.target !== e.currentTarget) return
      if (coverEditing) setCoverEditing(false)
      else void close() }}>
      <div role="dialog" aria-modal="true" aria-label="编辑番剧卡片" className="dlg catalog-edit" tabIndex={-1} ref={panel}
        onPointerDownCapture={event => {
          if (coverEditing && event.target instanceof Element && !event.target.closest('.dlg-cover-edit')) setCoverEditing(false)
        }}
        onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.stopPropagation()
        if (coverEditing) { setCoverEditing(false); panel.current?.focus({ preventScroll: true }) }
        else void close()
      }}>
        <span className="tape tl teal" />
        <button type="button" className="dlg-close" disabled={!!busy} onClick={() => void close()} aria-label="关闭" title="关闭"><Ic name="x" cls="ic" /></button>
        <h3 className="dlg-title">编辑卡片</h3>
        <p className="dlg-sub">{item.name}</p>

        <div className="catalog-edit-body">
          <div className="catalog-edit-cover">
            <div className="dlg-cover-edit">
              {item.cover ? <CatalogCover raw={item.cover} id={item.bgmId} scope={scope} role="edit" disabled={!!busy} trigger={editTrigger} />
                : editTrigger(<span className="dlg-cover dlg-cover-ph">＋ 添加封面</span>)}
              {busy === 'cover' && <span className="catalog-edit-cover-busy"><Spinner /></span>}
              {coverEditing && (
                <div className="dlg-cover-pop">
                  <input
                    disabled={!!busy} value={coverUrlDraft}
                    onChange={(e) => setCoverUrlDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void changeCover() }
                    }}
                    placeholder="网图 URL"
                    autoFocus
                  />
                  <div className="dlg-cover-pop-actions">
                    <button type="button" disabled={!!busy} onClick={() => void changeCover()}>应用网图</button>
                    <button type="button" disabled={!!busy} onClick={() => fileRef.current?.click()}>本地上传</button>
                  </div>
                </div>
              )}
            </div>
            {edited.cover && (
              <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy} onClick={() => void resetCover()}>恢复默认</button>
            )}
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void changeCover(file)
              }}
            />
          </div>

          <div className="catalog-edit-fields">
            <label className="field">
              <span className="field-label">中文名{edited.nameCn && <button type="button" className="field-reset" disabled={!!busy} onClick={() => setResetName(v => !v)}>{resetName ? '撤销恢复' : '恢复默认'}</button>}</span>
              <span className="field-row">
                <input disabled={!!busy} value={resetName ? '' : nameCn} placeholder={resetName ? '保存后恢复成 Bangumi 上的名字' : ''} maxLength={120} onChange={(e) => { setResetName(false); setNameCn(e.target.value) }} />
              </span>
            </label>
            <label className="field">
              <span className="field-label">标签{edited.tags && <button type="button" className="field-reset" disabled={!!busy} onClick={() => setResetTags(v => !v)}>{resetTags ? '撤销恢复' : '恢复默认'}</button>}</span>
              <span className="field-row">
                <input disabled={!!busy} value={resetTags ? '' : tags} placeholder={resetTags ? '保存后恢复成 Bangumi 上的标签' : '用空格或逗号分开，最多 10 个'} onChange={(e) => { setResetTags(false); setTags(e.target.value) }} />
              </span>
            </label>
          </div>
        </div>

        <button ref={externalTrigger} type="button" className="btn btn-sm btn-ghost external-watch-open" disabled={!!busy} onClick={() => setExternalEditing(true)}>{EXTERNAL_WATCH_EDIT_LABEL}</button>
        <p className={`form-note err catalog-edit-err${error ? '' : ' is-empty'}`} aria-live="polite">{error || ' '}</p>
        <button type="button" className="btn btn-primary btn-block" disabled={!!busy} onClick={save}>{busy === 'text' ? '保存中…' : '保存'}</button>
      </div>
    </div>
    {externalEditing && <CatalogExternalWatch bgmId={item.bgmId} title={item.nameCn || item.name} onClose={() => { setExternalEditing(false); externalTrigger.current?.focus({ preventScroll: true }) }} />}
    </>
  )
}
