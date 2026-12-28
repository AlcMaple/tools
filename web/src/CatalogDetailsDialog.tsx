import { CoverImage } from './CoverImage'
import { useEffect, useState } from 'react'
import { coverImageProps, fetchCatalogDetails, type CatalogDetails, type CatalogItem } from './api'
import { Ic, Spinner } from './SketchIcon'
import { useDownloadExit } from './DownloadExit'
import { CatalogDownloads } from './CatalogDownloads'
import { CatalogDialog } from './CatalogDialog'
import { SharedAnimeEditor } from './SharedAnimeEditor'
import { useAuth } from './auth'
import { toast } from './Toast'
import { publishCatalogEpisodes } from './externalWatch'

export function CatalogDetailsDialog({ id, onClose, canTrack, tracked, trackError, onTrack, onWatch, onSharedSaved }: {
  id: number
  onClose: () => void
  canTrack: boolean
  tracked: boolean
  trackError: string | null
  onTrack?: (item: CatalogItem) => void
  onWatch?: (item: CatalogItem) => void
  onSharedSaved?: () => void
}): JSX.Element {
  const { user } = useAuth()
  const [detail, setDetail] = useState<CatalogDetails | null>(null)
  const [error, setError] = useState('')
  const exit = useDownloadExit()
  const [downloads, setDownloads] = useState(false)
  const [editingShared, setEditingShared] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const ctl = new AbortController()
    void fetchCatalogDetails(id, ctl.signal).then(result => {
      if (ctl.signal.aborted) return
      setDetail(result)
      publishCatalogEpisodes(id, result.item.eps)
    }).catch((e: Error) => { if (!ctl.signal.aborted) setError(e.message) })
    return () => ctl.abort()
  }, [id, refresh])
  const item = detail?.item
  const originalTitle = item?.nameCn && item.name !== item.nameCn ? item.name : ''
  const cover = item?.shared && item.cover ? coverImageProps(item.cover) : null
  if (editingShared && item?.shared?.canEdit && user) return <SharedAnimeEditor id={id} ownerId={user.id} title={item.nameCn || item.name}
    onClose={() => setEditingShared(false)} onSaved={() => {
      setRefresh(prev => prev + 1)
      onSharedSaved?.()
      toast('公开资料已更新')
    }} />
  return (
    <CatalogDialog section={downloads ? '下载资源' : '作品简介'} title={item ? item.nameCn || item.name : '作品资料'}
      meta={item && [item.date, item.eps > 0 ? `${item.eps} 集` : '', item.score > 0 ? `★ ${item.score.toFixed(1)}` : '', item.shared ? '用户补充' : ''].filter(Boolean).join(' · ')}
      busy={!detail && !error} onClose={downloads ? () => exit.request(onClose) : onClose} actions={<>
        {trackError && <p className="catalog-details-status" role="alert">{trackError}</p>}
        {item && !downloads && <>
          {onWatch && !item.shared && <button type="button" className="btn btn-primary" onClick={() => onWatch(item)}><Ic name="play" cls="ic ic-sm" />{canTrack ? '观看' : '登录后观看'}</button>}
          {canTrack && onTrack && <button type="button" className="btn" disabled={tracked} onClick={() => onTrack(item)}>{tracked ? '已在追番' : '加入想看'}</button>}
          {item.shared?.canEdit && <button type="button" className="btn" onClick={() => setEditingShared(true)}><Ic name="pencil" cls="ic ic-sm" />编辑公开资料</button>}
        </>}
        {item && !item.downloadBlocked && <button type="button" className="btn" onClick={() => downloads ? exit.request(() => setDownloads(false)) : setDownloads(true)}><Ic name={downloads ? 'back' : 'download'} cls="ic ic-sm" />{downloads ? '返回简介' : '下载资源'}</button>}
      </>}>
        {exit.confirmation}
        {downloads && item && !item.downloadBlocked ? <CatalogDownloads title={item.nameCn || item.name} exit={exit} id={id} /> : error ? <p className="form-note err" role="alert">{error}</p> : !detail ? <p className="row"><Spinner size={20} />正在读取作品资料…</p> : <div className={cover ? 'shared-anime-cover' : undefined}>
          {cover && <CoverImage className="dlg-cover shared-anime-cover-thumb" alt="公开封面" {...cover} />}
          <div>
            {(originalTitle || detail.aliases.length > 0) && <dl className="catalog-details-names">
              {originalTitle && <><dt>作品原名</dt><dd>{originalTitle}</dd></>}
              {detail.aliases.length > 0 && <><dt>别名</dt><dd>{detail.aliases.join(' / ')}</dd></>}
            </dl>}
            {item && item.tags.length > 0 && <div className="catalog-tags">{item.tags.map(tag => <span key={tag}>{tag}</span>)}</div>}
            <h3>简介</h3>
            {detail.summaryStatus === 'available' ? <p className="catalog-details-summary">{detail.summary}</p> : <p className="muted">{detail.summaryStatus === 'empty' ? '这部作品暂时没有简介' : '简介暂未就绪'}</p>}
          </div>
        </div>}
    </CatalogDialog>
  )
}
