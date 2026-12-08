import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { desktopLibraryStore, useDesktopLibraryStatus } from '../stores/desktopLibraryStore'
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

function display(value: unknown): string {
  if (value === null || value === undefined) return '空'
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join('、') || '空'
  return JSON.stringify(value, null, 2)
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
  const text = status.mode === 'synced' ? '已同步' : status.mode === 'offline' ? '离线 · 改动保存在本机'
    : status.mode === 'saving' ? '正在保存…' : '正在同步…'
  const close = () => setOpen(null)
  return (
    <div className="relative flex items-center gap-2 shrink-0" aria-live="polite">
      {status.environment === 'development' && <span className="text-xs font-label text-tertiary">开发环境</span>}
      {loginNeeded ? <button className={control} onClick={() => setOpen('login')}>{status.mode === 'expired' ? '重新登录' : '登录后自动同步'}</button>
        : status.mode === 'migration' ? <button className={control + ' text-primary'} onClick={() => setOpen('migration')}>合并旧记录</button>
        : status.mode === 'error' ? <button className={control + ' text-error'} onClick={() => setOpen('error')}>查看同步问题</button>
        : <span className="text-xs font-label text-on-surface-variant">{text}</span>}
      {open === 'login' && loginNeeded && <DesktopAccountLoginDialog
        username={status.username} expired={status.mode === 'expired'} origin={status.origin}
        development={status.environment === 'development'} onClose={close} />}
      {status.conflicts.length > 0 && (
        <button className={control + ' text-tertiary'} onClick={() => setOpen('conflicts')}>{status.conflicts.length} 项冲突</button>
      )}
      {open === 'migration' && status.mode === 'migration' && status.migration && (
        <ModalShell onBackdrop={close}>
          <section className="space-y-4 p-5" role="dialog" aria-modal="true" aria-label="合并旧记录">
            <h2 className="text-lg font-bold">合并到 {status.username}</h2>
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-sm">
              <dt>本机</dt><dd>{status.migration.local} 条</dd>
              <dt>账号</dt><dd>{status.migration.web} 条</dd>
              {status.migration.legacy > 0 && <><dt>坚果云旧记录</dt><dd>{status.migration.legacy} 条</dd></>}
            </dl>
            <p className="text-sm text-on-surface-variant">先备份现有数据，再合并追番、锦囊妙计和妙语库</p>
            <div className="flex justify-end gap-2">
              <button className={choice} onClick={close}>稍后</button>
              <button className={choice + ' bg-primary/10 text-primary'} onClick={() => { close(); desktopLibraryStore.confirm() }}>备份并合并</button>
            </div>
          </section>
        </ModalShell>
      )}
      {open === 'error' && status.mode === 'error' && (
        <ModalShell onBackdrop={close}>
          <section className="space-y-4 p-5" role="dialog" aria-modal="true" aria-label="同步问题">
            <h2 className="text-lg font-bold">同步遇到问题</h2>
            <p className="break-words text-sm text-on-surface-variant">{status.detail}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <button className={choice} onClick={close}>关闭</button>
              {status.legacyReadFailed && <button className={choice} onClick={() => { close(); desktopLibraryStore.deferLegacy() }}>先同步本机和网页</button>}
              <button className={choice + ' text-primary'} onClick={() => { close(); desktopLibraryStore.resume() }}>重新连接</button>
            </div>
          </section>
        </ModalShell>
      )}
      {status.legacyDeferred && status.mode === 'synced' && (
        <button className={control} onClick={desktopLibraryStore.retryLegacy}>继续迁移旧记录</button>
      )}
      {open === 'conflicts' && status.conflicts.length > 0 && (
        <ModalShell onBackdrop={close}>
          <section className="p-5" role="dialog" aria-modal="true" aria-label="同步冲突">
            <div className="flex items-center justify-between gap-2 pb-3">
              <h2 className="text-lg font-bold">同步冲突</h2>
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
