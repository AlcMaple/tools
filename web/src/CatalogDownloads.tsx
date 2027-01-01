import { ask } from './ConfirmAction'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { cloudDownload, cloudDownloadKey, completeEpisodeFiles, coverageLabel, DOWNLOAD_KINDS, downloadKeywords, episodeDownloadResolver, infoHash,
  magnetForCopy, MAX_DOWNLOAD_EPISODES, type DownloadGroup, type DownloadLink, type DownloadPanelData, type DownloadResults, type DownloadSearch, type ManualDownloads, type Release } from '../shared/catalog-downloads'
import { DownloadConflict, fetchDownloadReleases, fetchManualDownloads, saveManualDownloads } from './api'
import { EpisodeLinksEditor } from './CatalogEpisodeDownloads'
import { useDownloadDraft, type DownloadExit } from './DownloadExit'
import { ExtensionInstall, OfficialDownload } from './OfficialDownload'
import { useAuth } from './auth'
import { NamedDownload } from './NamedDownload'
import { namedFile } from '../shared/named-download'
import { Ic, Spinner } from './SketchIcon'

const GROUPS: Record<DownloadGroup, { label: string; description?: string }> = {
  season: { label: '整季合集' },
  range: { label: '分集合集' },
  episode: { label: '单集' },
  mixed: { label: '混合收录', description: '一个包里有多季，或正片附带剧场版、特典等' },
  other: { label: '其他发布', description: '单独的特典、预告，或无法确认包含哪些集的资源' },
}
const GROUP_ORDER = Object.keys(GROUPS) as DownloadGroup[]
const ACTION = { file: '下载文件', torrent: '下载种子', page: '查看发布页' }
const SOURCES: Record<string, string> = { dmhy: '动漫花园', moe: '萌番组', mikan: '蜜柑计划' }

const byCoverage = (a: Release, b: Release): number => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || (a.first ?? 0) - (b.first ?? 0)

function directName(url: string) {
  const name = new URL(url).pathname.split('/').pop() || ''
  try { return decodeURIComponent(name) } catch { return name }
}

function DownloadRow({ release, onEdit, subjectTitle, scope, original, onOriginal }: { original?: string; onOriginal?: (url: string, name: string) => void; scope?: string; subjectTitle?: string; release: Release; onEdit?: () => void }): JSX.Element {
  const [copy, setCopy] = useState<'idle' | 'ok' | 'manual'>('idle')
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => { if (copy === 'manual') { field.current?.focus(); field.current?.select() } }, [copy])
  const tag = release.group === 'mixed' ? '多季或含附加内容' : release.group === 'other' ? '' : coverageLabel(release)
  const metadata = [tag, ...release.sources.map(s => SOURCES[s] ?? s), release.quality, release.nameMatch ? '按片名匹配' : ''].filter(Boolean)
  const copyLabel = release.kind === 'magnet' ? '磁力' : '直链'
  const copyValue = useMemo(() => release.kind === 'magnet' ? magnetForCopy(release.url) : release.url, [release.kind, release.url])
  const official = !!(subjectTitle && scope && release.kind === 'page' && release.first)
  const sourceId = official ? new URL(release.url).searchParams.get('v') : null
  const filename = official ? original : subjectTitle && release.kind === 'file' && release.group === 'episode' ? directName(release.url) : ''
  const share = release.kind === 'cloud' ? cloudDownload(release.url, release.code) : null
  const shares = share ? [share] : release.shares ?? []
  return <li className="download-row">
    <div className="flex flex-wrap items-baseline gap-x-2">
      <strong>{release.title}</strong>
      {filename ? <span className="muted small select-text [overflow-wrap:anywhere]">原文件名：{filename}</span>
        : sourceId && <span className="muted small select-text">资源编号：{sourceId}</span>}
    </div>
    <p className="muted small">{metadata.join(' · ')}</p>
    <div className="download-actions">
      {shares.map(entry => <span className="download-share" key={cloudDownloadKey(entry)}>
        <a className="btn btn-sm" href={entry.url} target="_blank" rel="noopener noreferrer">{entry.provider}</a>
        {entry.code && <span className="muted small">提取码 <code>{entry.code}</code></span>}
      </span>)}
      {subjectTitle && scope && release.kind === 'page' && release.first &&
        <OfficialDownload onOriginal={onOriginal} scope={scope} key={scope + release.url} title={subjectTitle} entries={[{ episode: release.first, url: release.url, page: true }]} />}
      {subjectTitle && release.kind === 'file' && release.group === 'episode' && release.first && <NamedDownload key={release.url} files={[namedFile(subjectTitle, release.first, release.url, release.quality)]} />}
      {!official && release.kind !== 'magnet' && release.kind !== 'cloud' && <a className="btn btn-sm" href={release.url} target="_blank" rel="noopener noreferrer" download={release.kind === 'file' || release.kind === 'torrent' || undefined}>{ACTION[release.kind]}</a>}
      {release.kind !== 'page' && release.kind !== 'cloud' && <button className="btn btn-ghost btn-sm download-copy" type="button" onClick={() => {
        void (async () => { try { await navigator.clipboard.writeText(copyValue); setCopy('ok') } catch { setCopy('manual') } })()
      }}>{copy === 'ok' ? '已复制' : '复制'}{copyLabel}</button>}
      {release.torrentUrl && <a className="download-text" href={release.torrentUrl} target="_blank" rel="noopener noreferrer" download>下载种子</a>}
      {release.pageUrl && (release.kind !== 'page' || release.pageUrl !== release.url) && <a className="download-text" href={release.pageUrl} target="_blank" rel="noopener noreferrer">发布页</a>}
      {onEdit && <button className="download-text" type="button" onClick={onEdit}>编辑链接</button>}
    </div>
    {copy === 'manual' && <label className="field"><span className="field-label">手动复制{copyLabel}</span><span className="field-row"><input ref={field} value={copyValue} readOnly /></span></label>}
  </li>
}

function LinkEditor({ exit, initial, eps, exists, onCancel, onSave }: {
  exit: DownloadExit; initial: DownloadLink; eps: number; exists: boolean; onCancel: () => void; onSave: (link: DownloadLink | null) => Promise<void>
}): JSX.Element {
  const [draft, setDraft] = useState(initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  useDownloadDraft(exit, Object.keys({ ...initial, ...draft }).some(key => {
    const field = key as keyof DownloadLink
    return (draft[field] ?? '') !== (initial[field] ?? '')
  }), busy)
  const coverageHintId = useId()
  async function submit(link: DownloadLink | null): Promise<void> {
    const action = link ? '更新链接' : '移除链接'
    const name = link?.title || initial.title
    if (busy) return
    if ((exists || !link) && !await ask(action + '？', `「${name}」的下载链接将${link ? '保存到全站下载列表' : '从全站下载列表移除'}`, action, !link)) return
    setBusy(true)
    setError('')
    try { await onSave(link) }
    catch (e) { setError(e instanceof Error ? e.message : '保存链接失败'); setConflict(e instanceof DownloadConflict) }
    finally { setBusy(false) }
  }
  return <form className="download-editor" onSubmit={e => { e.preventDefault(); void submit(draft) }}>
    <h3>{exists ? '编辑下载链接' : '补充下载链接'}</h3>
    <label className="field"><span className="field-label">发布名称</span><span className="field-row"><input autoFocus required maxLength={180} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></span></label>
    <fieldset><legend className="field-label">链接类型</legend><div className="download-choices">{(Object.entries(DOWNLOAD_KINDS) as [DownloadLink['kind'], string][]).map(([kind, label]) =>
      <button key={kind} type="button" aria-pressed={draft.kind === kind} onClick={() => setDraft({ ...draft, kind })}>{label}</button>)}</div></fieldset>
    <label className="field"><span className="field-label">链接地址</span><span className="field-row"><input type="text" required maxLength={16384} spellCheck={false} value={draft.url} placeholder={draft.kind === 'magnet' ? 'magnet:?xt=urn:btih:…' : 'https://…'} onChange={e => {
      const url = e.target.value
      setDraft({ ...draft, url, kind: cloudDownload(url) ? 'cloud' : draft.kind })
    }} /></span></label>
    {draft.kind === 'cloud' && <label className="field"><span className="field-label">提取码（选填）</span><span className="field-row"><input type="text" maxLength={16} pattern="[a-zA-Z0-9]{2,16}" value={draft.code ?? ''}
      placeholder={cloudDownload(draft.url)?.code ?? '没有可留空'} onChange={e => setDraft({ ...draft, code: e.target.value })} /></span></label>}
    <fieldset>
      <legend className="field-label">收录范围</legend>
      <div className="download-choices">
        {GROUP_ORDER.map(group => {
          const { label, description } = GROUPS[group]
          return <button key={group} type="button" aria-pressed={draft.group === group} aria-describedby={description ? `${coverageHintId}-${group}` : undefined}
            onClick={() => setDraft({ ...draft, group })}>{label}</button>
        })}
      </div>
      <dl className="download-coverage-hints muted small">
        {GROUP_ORDER.map(group => {
          const { label, description } = GROUPS[group]
          return description && <div key={group}><dt>{label}</dt><dd id={`${coverageHintId}-${group}`}>{description}</dd></div>
        })}
      </dl>
    </fieldset>
    {(draft.group === 'range' || draft.group === 'episode') && <div className="download-episodes">
      <label className="field"><span className="field-label">{draft.group === 'episode' ? '集数' : '起始集'}</span><span className="field-row"><input type="number" required min={1} max={eps || undefined} value={draft.first ?? ''} onChange={e => setDraft({ ...draft, first: e.target.value ? Number(e.target.value) : null })} /></span></label>
      {draft.group === 'range' && <label className="field"><span className="field-label">末集</span><span className="field-row"><input type="number" required min={(draft.first ?? 0) + 1} max={eps || undefined} value={draft.last ?? ''} onChange={e => setDraft({ ...draft, last: e.target.value ? Number(e.target.value) : null })} /></span></label>}
    </div>}
    <label className="field"><span className="field-label">字幕和画质（选填）</span><span className="field-row"><input maxLength={80} value={draft.quality} onChange={e => setDraft({ ...draft, quality: e.target.value })} placeholder="如 1080p · 简繁内封" /></span></label>
    <div className="download-actions download-save">
      {error && <p role="alert" className="download-notice">{error}</p>}
      <button type="submit" className="btn btn-primary" disabled={busy || conflict}>保存链接</button>
      <button type="button" className="btn" onClick={onCancel} disabled={busy}>取消</button>
      {exists && <button type="button" className="download-text" disabled={busy || conflict} onClick={() => void submit(null)}>移除此链接</button>}
    </div>
  </form>
}

function mergePages(previous: Release[], added: Release[]): Release[] {
  const merged = new Map(previous.map(r => [r.id, r]))
  for (const release of added) {
    const old = merged.get(release.id)
    if (!old) merged.set(release.id, release)
    else {
      const preferred = release.group === 'season' || (old.keywordOnly && !release.keywordOnly) ? release : old
      const shares = new Map<string, NonNullable<Release['shares']>[number]>()
      for (const share of [...(old.shares ?? []), ...(release.shares ?? [])]) {
        const key = cloudDownloadKey(share)
        if (!shares.get(key)?.code) shares.set(key, share)
      }
      merged.set(release.id, { ...preferred, shares: [...shares.values()], torrentUrl: preferred.torrentUrl ?? old.torrentUrl ?? release.torrentUrl,
        sources: [...new Set([...old.sources, ...release.sources])] })
    }
  }
  return [...merged.values()]
}

function DownloadKeywordSearch({ id, search, onSearch }: { id: number; search?: DownloadSearch; onSearch: (words?: string[]) => void }): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const edit = useRef<HTMLButtonElement>(null)
  const hintId = useId()
  return <div className="download-search">
    <div className="download-search-heading">
      <h3>AnimeGarden 搜索</h3>
      <div className="download-search-actions">
        {draft === null && search?.mode === 'keywords' && <button type="button" className="btn btn-sm btn-ghost" onClick={() => {
          edit.current?.focus({ preventScroll: true })
          onSearch()
        }}>恢复自动搜索</button>}
        <button type="button" className="btn btn-sm btn-ghost" ref={edit} aria-expanded={draft !== null} onClick={() => {
          setError('')
          const words = search?.mode === 'subject' ? search.suggestions : search?.keywords
          setDraft(draft === null ? words?.join('\n') ?? '' : null)
        }}>{draft === null ? '修改关键词' : '取消'}</button>
      </div>
    </div>
    {draft !== null ? <form className="download-search-form" onSubmit={event => {
      event.preventDefault()
      const words = downloadKeywords(draft.split(/\r?\n/))
      if (typeof words === 'string') { setError(words); return }
      setDraft(null)
      setError('')
      edit.current?.focus({ preventScroll: true })
      onSearch(words)
    }}>
      <label className="field">
        <span className="field-label">关键词</span>
        <textarea rows={3} maxLength={3000} value={draft} spellCheck={false} aria-invalid={!!error} aria-describedby={hintId} autoFocus onChange={event => { setDraft(event.target.value); setError('') }} />
      </label>
      <div className="download-search-submit">
        <p id={hintId} className={error ? 'download-search-error' : 'muted'} aria-live="polite">{error || '每行一个关键词，匹配其中任意一项'}</p>
        <button type="submit" className="btn btn-primary btn-sm"><Ic name="search" cls="ic ic-sm" />搜索</button>
      </div>
    </form> : search?.mode === 'subject' ? <p className="muted small">按 Bangumi 编号 {id} 搜索</p> : search && (
      <ul className="download-search-terms" aria-label="当前搜索关键词">{search.keywords.map(word => <li key={word}>{word}</li>)}</ul>
    )}
  </div>
}

export function CatalogDownloads({ id, season, exit, title }: { title: string; exit: DownloadExit; id: number; season?: string }): JSX.Element {
  const [manual, setManual] = useState<DownloadPanelData | null>(null)
  const [manualError, setManualError] = useState('')
  const [garden, setGarden] = useState<DownloadResults | null>(null)
  const [ani, setAni] = useState<DownloadResults | null>(null)
  const [mikan, setMikan] = useState<DownloadResults | null>(null)
  const [mikanPage, setMikanPage] = useState(1)
  const [mikanPaging, setMikanPaging] = useState(false)
  const [nextPage, setNextPage] = useState(2)
  const [paging, setPaging] = useState(false)
  const [keywords, setKeywords] = useState<string[]>()
  const [episode, setEpisode] = useState('')
  const [editing, setEditing] = useState<DownloadLink | null>(null)
  const [editingPlan, setEditingPlan] = useState(false)
  const [episodeLimit, setEpisodeLimit] = useState(24)
  const controller = useRef<AbortController>()
  const gardenRequest = useRef<AbortController>()
  const panel = useRef<HTMLDivElement>(null)
  const loadGarden = useCallback(async (words?: string[], page = 1): Promise<void> => {
    gardenRequest.current?.abort()
    const ctl = new AbortController()
    gardenRequest.current = ctl
    setPaging(page > 1)
    if (page === 1) {
      setGarden(null)
      setKeywords(words)
      setNextPage(2)
      setEpisode('')
    }
    try {
      const result = await fetchDownloadReleases(id, 'garden', page, ctl.signal, season, words)
      if (ctl.signal.aborted) return
      setGarden(old => page === 1 ? result : {
        ...result,
        items: mergePages(old?.items ?? [], result.items),
        more: result.more ?? old?.more,
        loginForKeywordCandidates: result.loginForKeywordCandidates || old?.loginForKeywordCandidates,
      })
      if (result.more !== undefined) setNextPage(page + 1)
    } catch (error) {
      if (!ctl.signal.aborted) setGarden(old => ({ ...old, items: old?.items ?? [], warning: error instanceof Error ? error.message : '下载资源请求失败' }))
    } finally {
      if (!ctl.signal.aborted) setPaging(false)
    }
  }, [id, season])
  useEffect(() => {
    const ctl = new AbortController()
    controller.current = ctl
    const active = () => !ctl.signal.aborted
    void fetchManualDownloads(id, ctl.signal, season).then(r => { if (active()) setManual(r) }).catch((e: Error) => { if (active()) setManualError(e.message) })
    void fetchDownloadReleases(id, 'ani', 1, ctl.signal, season).then(r => { if (active()) setAni(r) }).catch((e: Error) => { if (active()) setAni({ items: [], warning: e.message }) })
    void fetchDownloadReleases(id, 'mikan', 1, ctl.signal, season).then(r => { if (active()) setMikan(r) }).catch((e: Error) => { if (active()) setMikan({ items: [], warning: e.message }) })
    void loadGarden()
    return () => { ctl.abort(); gardenRequest.current?.abort() }
  }, [id, season, loadGarden])
  async function moreMikan(): Promise<void> {
    const ctl = controller.current!
    const page = mikanPage + 1
    setMikanPaging(true)
    try {
      const result = await fetchDownloadReleases(id, 'mikan', page, ctl.signal, season)
      if (ctl.signal.aborted) return
      setMikan(old => ({ ...result, items: mergePages(old?.items ?? [], result.items), more: result.more ?? old?.more }))
      if (result.more !== undefined) setMikanPage(page)
    } catch (error) {
      if (!ctl.signal.aborted) setMikan(old => ({ ...old, items: old?.items ?? [], warning: error instanceof Error ? error.message : '蜜柑计划查询失败' }))
    } finally { if (!ctl.signal.aborted) setMikanPaging(false) }
  }
  async function save(data: ManualDownloads): Promise<void> {
    try {
      const saved = await saveManualDownloads(id, data, season)
      setManual(saved)
      setEditing(null)
      setEditingPlan(false)
    } catch (e) {
      if (e instanceof DownloadConflict) {
        try { setManual(await fetchManualDownloads(id, controller.current!.signal, season)) }
        catch (readError) { setManualError((readError as Error).message) }
      }
      throw e
    }
  }
  function edit(link: DownloadLink): void {
    const share = cloudDownload(link.url, link.code)
    setEditing(share ? { ...link, kind: 'cloud', code: share.code } : link)
    panel.current?.closest('.catalog-details-body')?.scrollTo(0, 0)
  }
  function editPlan(): void {
    setEditingPlan(true)
    panel.current?.closest('.catalog-details-body')?.scrollTo(0, 0)
  }
  const { user } = useAuth()
  const scope = useMemo(() => user ? 'user:' + user.id + ':subject:' + id : crypto.randomUUID(), [user?.id, id])
  const [originals, setOriginals] = useState<Record<string, string>>({})
  function onOriginal(url: string, name: string) {
    const key = scope + ':' + url
    setOriginals(prev => ({ ...prev, [key]: name }))
    try { sessionStorage.setItem('episode-name:' + key, name) }
    catch (error) { console.warn('原文件名暂存失败', error) }
  }
  function originalFor(url: string) {
    const key = scope + ':' + url
    if (originals[key]) return originals[key]
    try { return sessionStorage.getItem('episode-name:' + key) ?? undefined }
    catch (error) { console.warn('原文件名读取失败', error); return undefined }
  }
  const files = useMemo(() => manual ? completeEpisodeFiles(manual, manual.episodes) : null, [manual])
  const episodeReleases = useMemo(() => {
    const plan = manual?.episodePlan
    const pages = manual?.downloadPages ?? {}
    const resolve = plan && episodeDownloadResolver(plan)
    const releases: Release[] = []
    const explicit = new Set(manual?.links.filter(l => l.kind === 'file' && l.group === 'episode').map(l => l.first))
    for (let number = 1; number <= Math.max(plan?.total ?? 0, ...Object.keys(pages).map(Number)); number++) {
      const found = plan && number <= plan.total ? resolve?.(number) : undefined
      if (found?.inferred && explicit.has(number)) continue
      if ((!found || found.inferred) && pages[number] && !explicit.has(number)) {
        releases.push({ id: 'official-' + number, title: '第 ' + number + ' 集', kind: 'page', url: pages[number], quality: '',
          group: 'episode', first: number, last: number, sources: ['官方下载页'] })
        continue
      }
      if (found) releases.push({ id: `episode-${number}`, title: `第 ${number} 集`, kind: 'file', url: found.url, quality: '',
        group: 'episode', first: number, last: number, sources: found.inferred ? ['管理员提供', '按链接规律生成'] : ['管理员提供'] })
    }
    return releases
  }, [manual])
  const mixed = useMemo(() => {
    if (!manual || !episodeReleases.some(r => r.kind === 'page')) return null
    const total = manual.episodePlan?.total || manual.watchTotal || manual.episodes
    if (total < 2 || total > MAX_DOWNLOAD_EPISODES) return null
    const byEpisode = new Map(episodeReleases.map(r => [r.first, r as DownloadLink]))
    for (const link of manual.links) {
      if (link.kind === 'file' && link.group === 'episode' && link.first && !byEpisode.has(link.first)) byEpisode.set(link.first, link)
    }
    const entries = []
    const seen = new Set<string>()
    for (let episode = 1; episode <= total; episode++) {
      const item = byEpisode.get(episode)
      if (!item || seen.has(item.url)) return null
      seen.add(item.url)
      entries.push({ episode, url: item.url, page: item.kind === 'page', quality: item.quality })
    }
    return entries
  }, [manual, episodeReleases])
  if (editing && manual) return <LinkEditor exit={exit} initial={editing} eps={manual.episodePlan?.total ?? manual.episodes} exists={manual.links.some(l => l.id === editing.id)} onCancel={() => exit.request(() => setEditing(null))} onSave={async link => {
    const links = !link ? manual.links.filter(l => l.id !== editing.id) : manual.links.some(l => l.id === editing.id)
      ? manual.links.map(l => l.id === editing.id ? link : l) : [...manual.links, link]
    await save({ revision: manual.revision, links })
  }} />
  if (editingPlan && manual) return <EpisodeLinksEditor exit={exit} initial={manual.episodePlan ?? { total: Math.max(1, Math.min(MAX_DOWNLOAD_EPISODES, manual.episodes || 12)), links: {}, infer: true }}
    onCancel={() => exit.request(() => setEditingPlan(false))} onSave={episodePlan => save({ revision: manual.revision, links: manual.links, episodePlan })} />
  const discovered = new Map(mergePages([...(ani?.items ?? []), ...(garden?.items ?? [])], mikan?.items ?? []).map(r => [r.id, r]))
  const supplied = manual?.links.map(link => {
    const share = cloudDownload(link.url, link.code)
    const key = link.kind === 'magnet' ? infoHash(link.url) : link.url
    const found = discovered.get(key)
    const match = found?.kind === link.kind ? found : undefined
    if (match) discovered.delete(key)
    return { ...match, ...link, ...(share ? { kind: 'cloud' as const, url: share.url, code: share.code } : {}), keywordOnly: false, sources: ['管理员补充', ...(match?.sources ?? [])] }
  }) ?? []
  for (const release of episodeReleases) discovered.delete(release.url)
  const all = [...supplied, ...episodeReleases, ...discovered.values()]
  const loading = !garden || !ani || !mikan || (!manual && !manualError)
  const errors = [...new Set([manualError, garden?.warning, ani?.warning, mikan?.warning].filter(Boolean))]
  const fitsEpisode = (l: Release): boolean => !episode || l.group === 'season' || (l.first !== null && l.last !== null && l.first <= Number(episode) && l.last >= Number(episode))
  const adminReleases = supplied.filter(fitsEpisode).sort(byCoverage)
  const planReleases = episodeReleases.filter(fitsEpisode)
  const suppliedShares = new Set(adminReleases.flatMap(release => {
    const share = cloudDownload(release.url, release.code)
    return share ? [cloudDownloadKey(share)] : []
  }))
  const filtered = [...discovered.values()].filter(fitsEpisode).map(release => release.shares?.length && suppliedShares.size
    ? { ...release, shares: release.shares.filter(share => !suppliedShares.has(cloudDownloadKey(share))) } : release)
  const alternative = (r: Release) => r.kind === 'file' || r.kind === 'cloud' || !!r.shares?.length
  const direct = filtered.filter(r => !r.keywordOnly && alternative(r)).sort(byCoverage)
  const candidates = filtered.filter(release => release.keywordOnly)
  const search = garden?.search ?? (keywords ? { mode: 'keywords', keywords } as const : undefined)
  const emptyKeywordPage = search?.mode === 'keywords' && garden?.items.length === 0 && !garden.warning && !garden.loginForKeywordCandidates
  return <div ref={panel} className="catalog-downloads">
    <DownloadKeywordSearch key={`${id}:${season ?? ''}`} id={id} search={search} onSearch={words => void loadGarden(words)} />
    <div className="download-tools">
      {!!all.length && <label className="download-filter field-row">按集筛选<input aria-label="按集筛选" type="number" min={1} value={episode} placeholder="全部" onChange={e => setEpisode(e.target.value)} /></label>}
      {manual?.canEdit && <button type="button" className="btn btn-sm" onClick={editPlan}><Ic name="edit" cls="ic ic-sm" />逐集设置下载</button>}
      {manual?.canEdit && <button type="button" className="btn btn-sm" onClick={() => edit({ id: crypto.randomUUID(), kind: 'file', url: '', title: '', group: 'other', first: null, last: null, quality: '' })}><Ic name="plus" cls="ic ic-sm" />补充链接</button>}
    </div>
    {loading && <p className="row muted small" role="status"><Spinner size={16} />正在查找下载资源…</p>}
    {errors.map((error, i) => <p className="download-warning" key={i} role="status"><Ic name="alert" cls="ic ic-sm" />{error}</p>)}
    {emptyKeywordPage && <p className="muted" role="status">{garden.more ? 'AnimeGarden 当前页没有匹配的发布' : 'AnimeGarden 未找到匹配的发布'}</p>}
    {garden?.loginForKeywordCandidates && <p className="muted small">登录后可查看关键词候选</p>}
    {!!(adminReleases.length || planReleases.length) && <section aria-label="管理员提供">
      <h3>管理员提供</h3>
      {episodeReleases.some(r => r.kind === 'page') && <ExtensionInstall />}
      {mixed && <div className="download-actions"><OfficialDownload onOriginal={onOriginal} scope={scope} key={scope + ':' + manual?.revision} title={title} entries={mixed} /></div>}
      {files && manual && !episodeReleases.some(r => r.kind === 'page') && <div className="download-actions">
        <NamedDownload key={manual.revision} files={files.map(f => namedFile(title, f.episode, f.url, manual.links.find(l => l.first === f.episode && l.url === f.url)?.quality))} />
      </div>}
      <ul>{adminReleases.map(r => <DownloadRow subjectTitle={title} key={r.id} release={r} onEdit={manual?.canEdit ? () => edit(r) : undefined} />)}
        {planReleases.slice(0, episodeLimit).map(r => <DownloadRow original={r.kind === 'page' ? originalFor(r.url) : undefined} onOriginal={onOriginal} scope={scope} subjectTitle={title} key={r.id} release={r} />)}</ul>
      {planReleases.length > episodeLimit && <button type="button" className="btn btn-sm" onClick={() => setEpisodeLimit(episodeLimit + 24)}>更多单集直链</button>}
    </section>}
    {!!direct.length && <section aria-label="直链与网盘"><h3>直链与网盘</h3><ul>
      {direct.map(r => <DownloadRow key={r.id} release={r} />)}
    </ul></section>}
    {GROUP_ORDER.map(group => {
      const { label, description } = GROUPS[group]
      const rows = filtered.filter(r => !r.keywordOnly && !alternative(r) && r.group === group).sort((a, b) => (a.first ?? 0) - (b.first ?? 0))
      return rows.length > 0 && <section key={group}>
        <h3>{label}</h3>
        {description && <p className="muted small">{description}</p>}
        <ul>{rows.map(r => <DownloadRow key={r.id} release={r} />)}</ul>
      </section>
    })}
    {!!candidates.length && <section aria-label="关键词候选"><h3>关键词候选</h3><p className="muted small">下载前请核对作品与集数</p><ul>{candidates.map(release => <DownloadRow key={release.id} release={release} />)}</ul></section>}
    {!loading && !filtered.length && !adminReleases.length && !planReleases.length && !emptyKeywordPage && !garden?.loginForKeywordCandidates && <p className="muted">{episode ? '已列出的资源里没有这一集' : errors.length ? '目前没有可显示的链接' : garden?.more || mikan?.more ? '当前页没有匹配的发布' : '暂未找到这部作品的下载资源'}</p>}
    <div className="download-actions download-more">
      {garden?.more && <button type="button" className="btn btn-sm" disabled={paging} aria-busy={paging} onClick={() => void loadGarden(keywords, nextPage)}>更多 AnimeGarden 发布</button>}
      {mikan?.more && <button type="button" className="btn btn-sm" disabled={mikanPaging} aria-busy={mikanPaging} onClick={() => void moreMikan()}>更多蜜柑发布</button>}
      <a className="download-text" href="https://open.ani.rip/" target="_blank" rel="noopener noreferrer">ANi 往期目录</a>
    </div>
    {all.some(r => r.kind === 'magnet') && <details className="download-help">
      <summary>怎样打开磁力？</summary>
      <p>点「复制磁力」，再到下载器的新建任务中粘贴</p>
    </details>}
  </div>
}
