import { Fragment, useEffect, useMemo, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { desktopLibraryStore, useDesktopLibraryStatus } from '../stores/desktopLibraryStore'
import {
  migrationCategories, migrationChoices, migrationConflictKey, migrationPlan,
  type MigrationCategory, type MigrationChoice, type MigrationPreview, type MigrationResolutions,
} from '../stores/desktopLibraryData'
import { ModalShell } from '../pages/homework/shared'
import type { LibraryCollection } from '../../../../web/shared/desktop-library'
import { DesktopAccountLoginDialog } from './DesktopAccountLoginDialog'

const labels: Record<LibraryCollection, string> = {
  tracks: '追番', recommendations: '推荐', bindings: '片源', homework: '作业查询', jjc: 'JJC 换防',
  pjjc: 'PJJC 换防', classic: '经典阵容', log: '记录', miaoyu: '妙语库', imports: '旧记录',
}
const fields: Record<string, string> = {
  episode: '进度', notes: '备注', userTags: '标签', status: '状态', title: '标题', text: '正文',
  cover: '封面', favorite: '最爱值', comments: '评论', images: '截图', goodEpisodes: '鉴赏神回',
  goodEpisodeNotes: '神回备注', xifan: '稀饭片源', girigiri: 'Girigiri 片源', items: '片源链接',
  novelVolume: '小说卷数', novelChapter: '小说章数', observeCount: '观望次数',
}
const control = 'rounded-md border border-outline-variant/30 px-2.5 py-1 text-xs font-label focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary active:opacity-70'
const choice = 'rounded-md border border-outline-variant/30 px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary active:opacity-70'
const promptedRoutes = new Set<string>()
const categoryNames: Record<MigrationCategory, string> = {
  anime: '动画', manga: '漫画', novel: '小说', recommendations: '推荐', homework: '锦囊妙计', miaoyu: '妙语库', judge: '接单评估',
}
const choiceNames: Record<MigrationChoice, string> = { web: '网页', desktop: '桌面', merge: '合并' }

function display(value: unknown): string {
  if (value === null || value === undefined) return '空'
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join('、') || '空'
  return JSON.stringify(value, null, 2)
}

function MigrationDialog({ plan, username, onClose }: {
  plan: MigrationPreview
  username?: string
  onClose: () => void
}): JSX.Element {
  const [choices, setChoices] = useState(plan.defaults)
  const [resolutions, setResolutions] = useState<MigrationResolutions>({})
  const [showReview, setShowReview] = useState(false)
  const [details, setDetails] = useState<MigrationCategory | null>(null)
  const result = useMemo(() => migrationPlan(plan, choices, resolutions), [plan, choices, resolutions])
  useEffect(() => {
    setChoices(plan.defaults)
    setResolutions({})
    setShowReview(false)
    setDetails(null)
  }, [plan])
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [onClose])
  return (
    <ModalShell onBackdrop={onClose} widthClass="w-[760px]">
      <section className="flex max-h-[90dvh] flex-col" role="dialog" aria-modal="true" aria-labelledby="migration-heading">
        <header className="flex items-start justify-between gap-4 border-b border-outline-variant/20 px-5 py-4 sm:px-6">
          <div>
            <h2 id="migration-heading" className="text-lg font-bold">迁移到 {username ?? '番外小站账号'}</h2>
            <p className="mt-1 text-sm text-on-surface-variant">
              桌面数据来自{plan.source === 'installed' ? '已安装的桌面版' : '当前桌面应用'}
            </p>
          </div>
          <button className={choice + ' grid size-9 shrink-0 place-items-center p-0'} type="button" aria-label="关闭" onClick={onClose}>
            <span className="material-symbols-outlined text-[18px] leading-none" aria-hidden="true">close</span>
          </button>
        </header>
        <div className="custom-scrollbar overflow-auto px-5 py-4 sm:px-6">
          <p className="mb-4 text-sm leading-relaxed text-on-surface-variant">
            选网页或桌面时，两端采用所选来源的整类记录。合并时，同一项改动采用较新的值
          </p>
          {plan.refreshed && <p className="mb-3 text-sm text-tertiary">记录已更新，请重新核对预览</p>}
          <table className="w-full min-w-[540px] border-collapse text-sm">
            <thead className="text-xs text-on-surface-variant">
              <tr>
                <th scope="col" className="pb-2 pr-2 text-left font-medium">记录</th>
                <th scope="col" className="pb-2 pr-3 text-left font-medium">方式</th>
                <th scope="col" className="pb-2 pr-2 text-right font-medium">网页 / 桌面</th>
                <th scope="col" className="pb-2 pr-2 text-right font-medium">新增<br />网页 / 桌面</th>
                <th scope="col" className="pb-2 pr-2 text-right font-medium">覆盖<br />网页 / 桌面</th>
                <th scope="col" className="pb-2 text-right font-medium">移除<br />网页 / 桌面</th>
              </tr>
            </thead>
            <tbody>
              {migrationCategories.map(category => {
                const summary = result.changes[category]
                const hasDetails = summary.added + summary.overwritten + summary.removed
                  + summary.desktopAdded + summary.desktopOverwritten + summary.desktopRemoved > 0
                return (
                  <Fragment key={category}>
                    <tr className="border-t border-outline-variant/20">
                      <th scope="row" className="whitespace-nowrap py-2 pr-2 text-left font-medium">
                        {hasDetails ? <button type="button" aria-expanded={details === category}
                          aria-label={`查看${categoryNames[category]}变动`} onClick={() => setDetails(details === category ? null : category)}
                          className="inline-flex items-center gap-1 text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
                          {categoryNames[category]}
                          <span className="material-symbols-outlined text-[14px] leading-none" aria-hidden="true">
                            {details === category ? 'expand_less' : 'expand_more'}
                          </span>
                        </button> : categoryNames[category]}
                      </th>
                      <td className="pr-3">
                        <div role="group" aria-label={categoryNames[category]} className="inline-flex gap-1 rounded-lg bg-surface-container-low p-1">
                          {migrationChoices.map(value => (
                            <button key={value} type="button" aria-pressed={choices[category] === value}
                              onClick={() => setChoices(previous => ({ ...previous, [category]: value }))}
                              className="rounded-md border border-transparent px-2.5 py-1 text-xs font-medium text-on-surface-variant aria-pressed:border-primary/40 aria-pressed:bg-primary/10 aria-pressed:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary active:opacity-70">
                              {choiceNames[value]}
                            </button>
                          ))}
                        </div>
                      </td>
                      <td className="pr-2 text-right tabular-nums">{summary.web} / {summary.desktop}</td>
                      <td className="pr-2 text-right tabular-nums">{summary.added} / {summary.desktopAdded}</td>
                      <td className="pr-2 text-right tabular-nums">{summary.overwritten} / {summary.desktopOverwritten}</td>
                      <td className={`text-right tabular-nums ${summary.removed || summary.desktopRemoved ? 'text-tertiary' : ''}`}>
                        {summary.removed} / {summary.desktopRemoved}
                      </td>
                    </tr>
                    {details === category && hasDetails && (
                      <tr>
                        <td colSpan={6} className="pb-3">
                          <ul className="custom-scrollbar max-h-36 space-y-1 overflow-y-auto rounded-lg bg-surface-container-low p-3 text-xs">
                            {result.records.filter(item => item.category === category).map(item => (
                              <li key={item.key} className="flex justify-between gap-3">
                                <span className="min-w-0 break-words">{item.title}</span>
                                <span className="shrink-0 text-on-surface-variant">
                                  {[item.web && '网页' + item.web, item.desktop && '桌面' + item.desktop].filter(Boolean).join(' · ')}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
          <p className="mt-3 text-xs text-on-surface-variant">接单评估两端共用同一份账号项目</p>
          {result.unresolved.length > 0 && (
            <div className="mt-4 space-y-3 border-t border-outline-variant/20 pt-3">
              <button type="button" aria-expanded={showReview} className={control + ' text-tertiary'} onClick={() => setShowReview(!showReview)}>
                核对 {result.unresolved.length} 项旧改动
              </button>
              {showReview && result.unresolved.map(issue => (
                <article key={migrationConflictKey(issue)} className="space-y-2">
                  <h3 className="text-sm font-medium">
                    {String(plan.web[issue.collection]?.[issue.id]?.titleCn || plan.web[issue.collection]?.[issue.id]?.title || issue.id)}
                    {' · '}{issue.field ? fields[issue.field] ?? issue.field : labels[issue.collection]}
                  </h3>
                  <div className="grid grid-cols-2 gap-2">
                    {([{ source: 'web', value: issue.remote }, { source: 'desktop', value: issue.local }] as const).map(option => (
                      <div key={option.source} className="min-w-0 space-y-2">
                        <pre className="custom-scrollbar max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-container-low p-2 text-xs text-on-surface-variant">{display(option.value)}</pre>
                        <button type="button" className={control} onClick={() => setResolutions(previous =>
                          ({ ...previous, [migrationConflictKey(issue)]: option.source }))}>采用{choiceNames[option.source]}值</button>
                      </div>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-outline-variant/20 px-5 py-4 sm:px-6">
          <p className="text-xs text-on-surface-variant">备份并校验通过后才开始迁移</p>
          <div className="ml-auto flex gap-2">
            <button type="button" className={choice} onClick={onClose}>稍后</button>
            <button type="button" className={choice + ' bg-primary text-on-primary disabled:opacity-40'} disabled={result.unresolved.length > 0}
              onClick={() => desktopLibraryStore.confirm(choices, resolutions)}>备份并迁移</button>
          </div>
        </footer>
      </section>
    </ModalShell>
  )
}

export function DesktopLibraryStatus({ promptLogin = false }: { promptLogin?: boolean }): JSX.Element {
  const status = useDesktopLibraryStatus()
  const { pathname } = useLocation()
  const [open, setOpen] = useState<'login' | 'conflicts' | 'migration' | 'error' | null>(null)
  const loginNeeded = status.mode === 'local' || status.mode === 'expired'
  useEffect(() => {
    if (!promptLogin) return
    if (!loginNeeded) {
      if (status.mode !== 'starting') promptedRoutes.clear()
      return
    }
    const key = status.origin + ':' + status.mode + ':' + pathname
    if (promptedRoutes.has(key)) return
    promptedRoutes.add(key)
    setOpen('login')
  }, [loginNeeded, pathname, promptLogin, status.mode, status.origin])
  const text = status.mode === 'synced' ? '已同步' : status.mode === 'offline' ? status.detail ?? '离线 · 改动保存在本机'
    : status.mode === 'saving' ? '正在保存…' : status.detail ?? '正在同步…'
  const close = () => setOpen(null)
  return (
    <div className="relative flex items-center gap-2 shrink-0" aria-live="polite">
      {status.environment === 'development' && <span className="text-xs font-label text-tertiary">开发环境</span>}
      {loginNeeded ? <button className={control} onClick={() => setOpen('login')}>{status.mode === 'expired' ? '重新登录' : '登录后自动同步'}</button>
        : status.mode === 'migration' ? <button className={control + ' text-primary'} onClick={() => setOpen('migration')}>查看迁移方案</button>
        : status.mode === 'error' ? <button className={control + ' text-error'} onClick={() => setOpen('error')}>查看同步问题</button>
        : <span className="text-xs font-label text-on-surface-variant">{text}</span>}
      {open === 'login' && loginNeeded && <DesktopAccountLoginDialog
        username={status.username} expired={status.mode === 'expired'} origin={status.origin}
        development={status.environment === 'development'} onClose={close} />}
      {status.conflicts.length > 0 && (
        <button className={control + ' text-tertiary'} onClick={() => setOpen('conflicts')}>核对 {status.conflicts.length} 项旧改动</button>
      )}
      {open === 'migration' && status.mode === 'migration' && status.migration && (
        <MigrationDialog plan={status.migration} username={status.username} onClose={close} />
      )}
      {open === 'error' && status.mode === 'error' && (
        <ModalShell onBackdrop={close}>
          <section className="space-y-4 p-5" role="dialog" aria-modal="true" aria-label="同步问题">
            <header className="flex items-start justify-between gap-3">
              <h2 className="text-lg font-bold">同步未完成</h2>
              <button className={choice + ' grid size-9 shrink-0 place-items-center p-0'} type="button" aria-label="关闭" onClick={close}>
                <span className="material-symbols-outlined text-[18px] leading-none" aria-hidden="true">close</span>
              </button>
            </header>
            <div className="space-y-2 text-sm text-on-surface-variant">
              <p className="break-words">{status.detail}</p>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <button className={choice + ' bg-primary text-on-primary'} onClick={() => { close(); desktopLibraryStore.resume() }}>
                继续同步
              </button>
            </div>
          </section>
        </ModalShell>
      )}
      {open === 'conflicts' && status.conflicts.length > 0 && (
        <ModalShell onBackdrop={close}>
          <section className="p-5" role="dialog" aria-modal="true" aria-label="核对旧改动">
            <div className="flex items-center justify-between gap-2 pb-3">
              <h2 className="text-lg font-bold">核对旧改动</h2>
              <button className={control} onClick={close}>关闭</button>
            </div>
            <div className="max-h-[60vh] overflow-y-auto custom-scrollbar space-y-4">
              {status.conflicts.map(issue => (
                <article key={JSON.stringify([issue.collection, issue.id, issue.field, issue.local, issue.remote])} className="space-y-2 border-t border-outline-variant/20 pt-3">
                  <h3 className="font-bold text-sm">{labels[issue.collection]} · {desktopLibraryStore.recordTitle(issue)} · {issue.field ? fields[issue.field] ?? issue.field : '整条记录'}</h3>
                  <div className="grid grid-cols-2 gap-2">
                    {[{ label: '保留当前值', value: issue.remote, local: false }, { label: '应用另一份', value: issue.local, local: true }].map(option => (
                      <div key={option.label} className="min-w-0 space-y-2">
                        <pre className="max-h-36 overflow-y-auto custom-scrollbar whitespace-pre-wrap break-words text-xs text-on-surface-variant">{issue.field === null && option.value === null ? '已移除' : display(option.value)}</pre>
                        <button className={choice} onClick={() => desktopLibraryStore.resolve(issue, option.local)}>{option.label}</button>
                      </div>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          </section>
        </ModalShell>
      )}
    </div>
  )
}
