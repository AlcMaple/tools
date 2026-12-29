import { isArchiveId } from '../../shared/archive-id'
import type { SourceBinding, SourceId, Track } from '../api'
import { Ic } from '../SketchIcon'
import { CatalogDownloadButton } from '../CatalogDialog'
import { ExternalWatchEditButton } from '../CatalogExternalWatch'
import { ContinueWatchAction, type WatchChoice } from './WatchActions'
import { watchEp } from './common'
import { SeasonStamp } from './SeasonStamp'
import { isSharedAnimeId } from '../../shared/shared-anime'

// ── 列表行（只读速览）────────────────────────────────────────────────────────
// 列表只负责让用户快速扫过追番，不提供改集数 / 改状态 / 改最爱等编辑控件。
// 手动条目先回填作品身份，避免从同名作品打开错误的播放或下载资源
export function TrackListRow({
  t, ranking,
  bound,
  locating,
  onContinue,
  nextWatch,
  onMarkGood,
  onBackfill,
  onSharedDetails,
  canEditExternalWatch,
}: {
  t: Track
  ranking?: string
  bound: Partial<Record<SourceId, SourceBinding>>
  locating: boolean
  onContinue: WatchChoice['onPick']
  nextWatch?: WatchChoice
  onMarkGood: () => void
  onBackfill: () => void
  onSharedDetails: () => void
  canEditExternalWatch: boolean
}): JSX.Element {
  const title = t.titleCn || t.title
  const ep = watchEp(t)
  const episodeLabel = t.status === 'considering'
    ? '还没开动'
    : t.totalEpisodes === 0 ? '无正篇' : t.totalEpisodes != null
      ? `EP ${t.episode} / ${t.totalEpisodes}`
      : `EP ${t.episode}`

  return (
    <article className={`trk-list-row${t.status === 'considering' ? ' is-considering' : ''}`}>
      <span className={`tape tr ${t.status === 'considering' ? 'lav' : 'teal'}`} aria-hidden="true" />
      <div className="trk-list-main">
        <div className="trk-list-title" title={title}>{title}</div>
        <div className="trk-list-meta">
          <SeasonStamp ranking={ranking} airDate={t.airDate} className="list-season" />
          <span className="trk-list-ep">{episodeLabel}</span>
          <FavoriteDisplay value={t.favorite} />
        </div>
      </div>

      <div className="trk-list-actions">
        {isSharedAnimeId(t.bgmId) ? (
          <>
            <button type="button" className="btn btn-sm" onClick={onSharedDetails}>作品资料</button>
            {!t.downloadBlocked && <CatalogDownloadButton id={t.bgmId} title={title} />}
          </>
        ) : t.bgmId < 0 ? (
          <button type="button" className="btn btn-sm btn-primary" onClick={onBackfill} title="从这条标题回填 BGM 条目">
            <Ic name="refresh" cls="ic ic-sm" />
            回填 BGM
          </button>
        ) : (
          <>
            <ContinueWatchAction
              bgmId={t.bgmId}
              label={t.status === 'considering' ? '试看一集' : '继续看'}
              ep={ep}
              bound={bound}
              locating={locating}
              onPick={onContinue}
              next={nextWatch}
            />
            {canEditExternalWatch && <ExternalWatchEditButton bgmId={t.bgmId} title={title} />}
            {!t.downloadBlocked && <CatalogDownloadButton id={t.bgmId} title={title} />}
            {!isArchiveId(t.bgmId) && <a
              className="btn btn-sm btn-ghost"
              href={`https://bgm.tv/subject/${t.bgmId}`}
              target="_blank"
              rel="noreferrer"
              title="在 Bangumi 查看详情"
            >
              <Ic name="external" cls="ic ic-sm" />
              BGM
            </a>}
          </>
        )}
        <button
          type="button"
          className={`btn btn-sm btn-ghost${t.goodEpisodes.length > 0 ? ' ge-trigger-on' : ''}`}
          onClick={onMarkGood}
          title={t.goodEpisodes.length > 0 ? `已标 ${t.goodEpisodes.length} 集好看` : '标记鉴赏神回'}
        >
          <Ic name="star" cls="ic ic-sm" />
          {t.goodEpisodes.length > 0 ? t.goodEpisodes.length : '鉴赏神回'}
        </button>
      </div>
    </article>
  )
}

function FavoriteDisplay({ value }: { value: number }): JSX.Element {
  const level = Number.isFinite(value) ? Math.min(6, Math.max(0, Math.floor(value))) : 0
  return (
    <span className="trk-list-favorite" role="img" aria-label={`最爱程度 ${level}/6`}>
      <span className="fav-hearts fav-hearts-readonly" aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} className={`fav-heart${i < level ? ' on' : ''}`}>
            <Ic name="heart" cls="ic ic-sm" />
          </span>
        ))}
      </span>
      <span className="trk-list-favorite-value">{level}/6</span>
    </span>
  )
}
