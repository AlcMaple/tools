import { useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react'
import {
  libraryEqual, mergeLibrary, type DesktopAccount, type DesktopAccountScope, type DesktopCredentials, type DesktopDataEnvironment,
  type DesktopLibraryJournal, type DesktopLibrarySnapshot, type DesktopRegistration,
  type Library, type LibraryConflict, type LibraryRow,
} from '../../../../web/shared/desktop-library'
import { animeTrackStore, normalizeTracks } from './animeTrackStore'
import { recommendationStore, normalizeRecommendations } from './recommendationStore'
import {
  desktopBatchResult, desktopRemote, getDesktopBatch, imagesIn, legacyKeys, migrationPlan, pageRows, readMigrationSource,
  rowsOf, sameContent, splitDesktopBatch, trackList, trackRows,
  type MigrationChoices, type MigrationPreview, type MigrationResolutions, type PageCollection,
} from './desktopLibraryData'
import { backupCorrupt, reportError } from '../utils/reportError'

type Mode = 'starting' | 'local' | 'saving' | 'syncing' | 'synced' | 'offline' | 'expired' | 'migration' | 'error'
interface Status {
  mode: Mode
  scope: string
  username?: string
  origin?: string
  environment?: DesktopDataEnvironment
  detail?: string
  migration?: MigrationPreview
  conflicts: LibraryConflict[]
}

type PendingBatch = NonNullable<DesktopLibraryJournal['batch']>
interface Migration {
  installed: Record<string, string>
  current: Record<string, string>
  sources: ReturnType<typeof readMigrationSource>[]
  draft: Library
  rev: number
  viewRev: number
  judgeSeq: number
  plan: MigrationPreview
}
interface Profile extends DesktopAccountScope {
  username: string
  current: DesktopLibraryJournal
  owner: boolean | null
  remote?: DesktopLibrarySnapshot
  migration?: Migration
  approval?: { choices: MigrationChoices; resolutions: MigrationResolutions }
  pendingSave?: Promise<void>
}

const emptyJournal = (): DesktopLibraryJournal => ({ initialized: false, base: {}, working: {}, conflicts: [] })
const count = (data: Library) => Object.entries(data).reduce((total, [kind, rows]) =>
  kind === 'bindings' || kind === 'imports' ? total : total + Object.keys(rows).length, 0)
const conflictKey = (issue: LibraryConflict) => JSON.stringify([issue.collection, issue.id, issue.field, issue.local, issue.remote])
const ownerOf = ({ origin, accountId }: DesktopAccountScope): DesktopAccountScope => ({ origin, accountId })

function joinConflicts(existing: LibraryConflict[], discovered: LibraryConflict[]): LibraryConflict[] {
  return [...new Map([...existing, ...discovered].map(issue => [conflictKey(issue), issue])).values()]
}

class DesktopLibraryStore {
  private profile?: Profile
  private account?: DesktopAccount
  private status: Status = { mode: 'starting', scope: 'starting', conflicts: [] }
  private generation = 0
  private running?: Promise<void>
  private paused = false
  private networkPaused = false
  private changeTimer?: number
  private reconnectTimer?: number
  private resumedTransport = false
  private foregroundTimer?: number
  private published?: Library
  private readonly localPages = new Map<string, Record<string, LibraryRow>>()
  private readonly listeners = new Set<() => void>()
  private readonly verifiedImages = new Set<string>()
  private applying = false

  private pendingMigration(profile = this.profile): MigrationPreview | undefined {
    return profile?.approval === undefined ? profile?.migration?.plan : undefined
  }

  getStatus = (): Status => this.status
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void { for (const listener of this.listeners) listener() }

  private show(mode: Mode, detail?: string, migration?: Status['migration']): void {
    const p = this.profile
    if (mode === 'synced') this.resumedTransport = false
    this.status = {
      mode, detail, migration, conflicts: p?.current.conflicts ?? [],
      username: this.account?.username, origin: this.account?.origin, environment: this.account?.environment,
      scope: p ? `${p.origin}:${p.accountId}` : mode === 'local' ? `local:${this.account?.origin ?? ''}` : 'starting',
    }
    this.emit()
  }

  start = (): (() => void) => {
    const transition = () => { void this.switchAccount() }
    const stop = window.desktopLibraryApi.onAccountChanged(transition)
    const localChanged = () => {
      if (this.applying || !this.profile) return
      const tracks = trackRows(animeTrackStore.list())
      this.change({ ...tracks, recommendations: rowsOf(recommendationStore.list()) })
    }
    const stops = [animeTrackStore.subscribe(localChanged), recommendationStore.subscribe(localChanged)]
    const focus = () => { if (!document.hidden && !this.paused) void this.sync() }
    const online = () => { if (this.networkPaused || this.status.mode === 'offline' || !this.paused) this.resume() }
    const offline = () => {
      if (this.profile && this.account?.loggedIn && !this.pendingMigration()) this.show('offline')
    }
    window.addEventListener('focus', focus)
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', focus)
    transition()
    return () => {
      this.generation++
      window.clearTimeout(this.changeTimer)
      window.clearTimeout(this.reconnectTimer)
      window.clearInterval(this.foregroundTimer)
      stop()
      stops.forEach(unsubscribe => unsubscribe())
      window.removeEventListener('focus', focus)
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', focus)
    }
  }

  monitor(active: boolean): () => void {
    if (active) {
      if (!this.paused) void this.sync()
      this.foregroundTimer = window.setInterval(() => {
        if (!this.paused && !document.hidden) void this.sync()
      }, 4000)
    }
    return () => window.clearInterval(this.foregroundTimer)
  }

  private publish(profile?: Profile, switching = false): void {
    const next = profile?.current.working
    this.applying = true
    try {
      if (switching || !libraryEqual(next?.tracks, this.published?.tracks) || !libraryEqual(next?.bindings, this.published?.bindings)) {
        const tracks = profile ? trackList(profile.current.working, profile.origin) : null
        if (switching) animeTrackStore.useAccount(tracks, this.localKey(legacyKeys.tracks))
        else if (tracks) animeTrackStore.replaceAll(tracks)
      }
      if (switching || !libraryEqual(next?.recommendations, this.published?.recommendations)) {
        const recs = profile ? normalizeRecommendations(Object.values(next?.recommendations ?? {})) : null
        if (switching) recommendationStore.useAccount(recs, this.localKey(legacyKeys.recommendations))
        else if (recs) recommendationStore.replaceAll(recs)
      }
      this.published = next
    } finally {
      this.applying = false
    }
  }

  private async switchAccount(): Promise<void> {
    const generation = ++this.generation
    this.running = undefined
    window.clearTimeout(this.changeTimer)
    window.clearTimeout(this.reconnectTimer)
    this.paused = false
    this.networkPaused = false
    this.resumedTransport = false
    try {
      const account = await window.webAccountApi.status()
      if (generation !== this.generation) return
      this.account = account
      if (!account.loggedIn && !account.expired) {
        this.profile = undefined
        this.publish(undefined, true)
        this.show('local')
        return
      }
      if (this.profile?.accountId === account.accountId && this.profile.origin === account.origin) {
        if (account.expired) this.show('expired')
        else this.resume()
        return
      }
      let opened: DesktopLibrarySnapshot | null = null
      let id = account.accountId
      this.profile = undefined
      this.show('starting')
      if (!id && account.loggedIn) {
        opened = await window.desktopLibraryApi.snapshot(ownerOf(account))
        id = opened?.accountId ?? 0
      }
      if (!id || generation !== this.generation) {
        if (generation === this.generation) this.show('expired')
        return
      }
      const owner = { accountId: id, origin: account.origin }
      const saved = await window.desktopLibraryApi.load(owner)
      if (generation !== this.generation) return
      const profile: Profile = {
        ...owner, username: opened?.username ?? account.username, current: saved.journal ?? emptyJournal(),
        owner: saved.legacyOwned, remote: opened ?? undefined,
      }
      this.profile = profile
      this.publish(profile, true)
      if (account.expired) this.show('expired')
      else this.resume()
    } catch (error) {
      if (generation === this.generation) this.fail(error)
    }
  }

  private fail(error: unknown): void {
    reportError('desktop-library', error)
    const message = String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    const timeout = /^(?:timeout|net::ERR_TIMED_OUT)$/i.test(message)
    const interrupted = timeout || /^net::ERR_(CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED)$/.test(message)
    const detail = timeout ? '网页服务器连接超时，未确认的改动已保存在本机' : message
    this.paused = true
    const disconnected = !navigator.onLine || detail === 'net::ERR_INTERNET_DISCONNECTED'
    this.networkPaused = disconnected
    if (interrupted && !disconnected && this.profile && this.account?.loggedIn && !this.resumedTransport) {
      this.resumedTransport = true
      this.show('offline', '连接中断，稍后自动继续')
      this.reconnectTimer = window.setTimeout(() => this.resume(), 2000 + Math.random() * 1000)
      return
    }
    this.show(this.account?.expired ? 'expired' : disconnected ? 'offline' : 'error', detail)
  }

  private persist(profile: Profile): Promise<void> {
    return profile.pendingSave = window.desktopLibraryApi.save(ownerOf(profile), profile.current)
  }

  private change(changes: Library): void {
    const profile = this.profile
    if (!profile) return
    profile.current = { ...profile.current, working: { ...profile.current.working, ...changes } }
    this.published = { ...this.published, ...changes }
    if (this.status.mode === 'offline' || this.status.mode === 'synced') this.show('saving')
    else this.emit()
    void this.persist(profile).then(() => {
      if (this.profile !== profile) return
      if (this.account?.expired) this.show('expired')
      else if (this.pendingMigration(profile)) return
      else if (!navigator.onLine || this.networkPaused) this.show('offline')
      else if (!this.paused) {
        this.show('syncing')
        window.clearTimeout(this.changeTimer)
        this.changeTimer = window.setTimeout(() => { void this.sync() }, 350)
      }
    }).catch(error => { if (this.profile === profile) this.fail(error) })
  }

  private localKey(key: string): string {
    const account = this.account
    return !account || account.origin === account.legacyOrigin ? key : `${key}:${account.origin}`
  }

  private getLocal(collection: PageCollection): Record<string, LibraryRow> {
    const key = this.localKey(legacyKeys[collection])
    const saved = this.localPages.get(key)
    if (saved) return saved
    const raw = localStorage.getItem(key)
    let rows: Record<string, LibraryRow>
    try {
      rows = pageRows(collection, raw === null ? [] : JSON.parse(raw))
    } catch (error) {
      backupCorrupt(key, raw)
      reportError('desktop-library:local', error)
      rows = noRows
    }
    this.localPages.set(key, rows)
    return rows
  }

  pageSnapshot(collection: PageCollection): Record<string, LibraryRow> {
    return this.profile ? this.profile.current.working[collection] ?? noRows : this.getLocal(collection)
  }

  pageChange<T extends object>(collection: PageCollection, action: SetStateAction<T[]>, normalize: (raw: unknown) => T[], scope: string): void {
    if (scope !== this.status.scope) return
    try {
      const before = this.pageSnapshot(collection)
      const existing = normalize(Object.values(before))
      const rows = pageRows(collection, typeof action === 'function' ? action(existing) : action)
      const normalized = pageRows(collection, existing)
      const now = Date.now()
      for (const [id, row] of Object.entries(rows)) {
        rows[id] = sameContent(row, normalized[id]) ? before[id] ?? row
          : { ...row, updatedAt: collection === 'miaoyu' || collection === 'log' ? now : new Date(now).toISOString() }
      }
      if (this.profile) this.change({ [collection]: rows })
      else {
        const key = this.localKey(legacyKeys[collection])
        localStorage.setItem(key, JSON.stringify(Object.values(rows)))
        this.localPages.set(key, rows)
        this.emit()
      }
    } catch (error) { this.fail(error) }
  }

  resume = (): void => {
    window.clearTimeout(this.reconnectTimer)
    this.paused = false
    this.networkPaused = false
    if (!this.profile) { void this.switchAccount(); return }
    const preview = this.pendingMigration()
    if (preview && this.account?.loggedIn) { this.show('migration', undefined, preview); return }
    void this.sync()
  }

  login = async (input: DesktopCredentials): Promise<DesktopAccount> => {
    await this.profile?.pendingSave
    return window.webAccountApi.login(input)
  }

  register = async (input: DesktopRegistration): Promise<DesktopAccount> => {
    await this.profile?.pendingSave
    return window.webAccountApi.register(input)
  }

  logout = async (): Promise<DesktopAccount> => {
    await this.profile?.pendingSave
    return window.webAccountApi.logout()
  }

  confirm = (choices: MigrationChoices, resolutions: MigrationResolutions): void => {
    const profile = this.profile
    const preview = this.pendingMigration(profile)
    if (!profile || !preview || migrationPlan(preview, choices, resolutions).unresolved.length) return
    profile.approval = { choices, resolutions }
    this.resume()
  }

  recordTitle(issue: LibraryConflict): string {
    const row = this.profile?.current.working[issue.collection]?.[issue.id]
      ?? this.profile?.current.working.tracks?.[issue.id]
    const title = row?.titleCn || row?.title || row?.text || row?.toWhom
    return typeof title === 'string' && title ? title.slice(0, 50) : issue.id
  }

  resolve = (issue: LibraryConflict, keepLocal: boolean): void => {
    const profile = this.profile
    if (!profile) return
    const rows = { ...profile.current.working[issue.collection] }
    if (keepLocal) {
      if (issue.field === null) {
        if (issue.local === null) delete rows[issue.id]
        else rows[issue.id] = issue.local as LibraryRow
      } else if (rows[issue.id]) {
        const next = { ...rows[issue.id] }
        if (issue.local === null) delete next[issue.field]
        else next[issue.field] = issue.local
        rows[issue.id] = next
      }
    }
    profile.current = { ...profile.current, conflicts: profile.current.conflicts.filter(item => conflictKey(item) !== conflictKey(issue)) }
    this.change({ [issue.collection]: rows })
    this.publish(profile)
    this.show(this.status.mode)
  }

  private async migration(profile: Profile, snapshot: DesktopLibrarySnapshot, check: () => void): Promise<boolean> {
    const api = window.desktopLibraryApi
    const owner = ownerOf(profile)
    const web = desktopRemote(snapshot)
    const current: Record<string, string> = {}
    if (profile.owner !== false) {
      for (const key of Object.values(legacyKeys)) {
        const value = localStorage.getItem(this.localKey(key))
        if (value !== null) current[key] = value
      }
    }
    const installed = profile.owner === false || window.location.protocol === 'file:'
      ? {} : profile.migration?.installed ?? await api.installedSource(owner)
    check()
    const currentSource = readMigrationSource(current)
    const installedData = readMigrationSource(installed)
    const useInstalled = count(installedData.data) > 0
    const source = useInstalled ? installedData : currentSource
    const draft = profile.current.working
    if (!count(source.data) && !count(draft)) {
      profile.current = { ...profile.current, initialized: true, base: web, working: web }
      await this.persist(profile)
      return true
    }
    const judge = await api.judgeSummary(owner)
    check()
    let migration = profile.migration
    if (!migration || migration.rev !== snapshot.rev || migration.viewRev !== snapshot.viewRev
      || migration.judgeSeq !== judge.seq || !libraryEqual(current, migration.current) || !libraryEqual(draft, migration.draft)) {
      const local = mergeLibrary({}, draft, source.data, {}, true).view
      const plan: MigrationPreview = {
        local, web, legacyCovers: Object.fromEntries(source.covers), tombstones: snapshot.tombstones,
        judgeCount: judge.count, source: useInstalled ? 'installed' : 'current', refreshed: !!migration,
        defaults: profile.approval?.choices ?? {
          anime: Object.values(web.tracks ?? {}).some(row => row.subjectType !== 'manga' && row.subjectType !== 'novel')
            || snapshot.tombstones.tracks?.length ? 'web' : 'merge',
          manga: 'merge', novel: 'merge', recommendations: 'merge', judge: 'web',
          homework: count({ ...local, tracks: {}, recommendations: {}, miaoyu: {} }) && !count({ ...web, tracks: {}, recommendations: {}, miaoyu: {} }) ? 'desktop' : 'merge',
          miaoyu: Object.keys(local.miaoyu ?? {}).length && !Object.keys(web.miaoyu ?? {}).length ? 'desktop' : 'merge',
        },
      }
      profile.migration = migration = { current, installed, sources: [currentSource, installedData], draft,
        rev: snapshot.rev, viewRev: snapshot.viewRev, judgeSeq: judge.seq, plan }
      profile.approval = undefined
    }
    if (!profile.approval) { this.show('migration', undefined, migration.plan); return false }

    const { choices, resolutions } = profile.approval
    const result = migrationPlan(migration.plan, choices, resolutions)
    getDesktopBatch(snapshot, web, result.view)
    this.show('syncing', '正在备份并校验两端记录…')
    const localImages = [...migration.sources.flatMap(source => imagesIn(source.data)), ...imagesIn(draft)]
    const covers = await api.backup(owner, { installed, local: current, web: snapshot, draft, choices, resolutions },
      localImages, imagesIn(web), migration.sources.flatMap(source => source.covers), result.covers)
    check()
    const fresh = await api.snapshot(owner, snapshot)
    check()
    if (fresh || !libraryEqual(profile.current.working, draft)) {
      profile.approval = undefined
      return this.migration(profile, fresh ?? snapshot, check)
    }
    await api.claim(owner)
    check()
    profile.current = { ...profile.current, initialized: true, base: web, working: result.view, legacyCovers: covers }
    profile.migration = undefined
    profile.approval = undefined
    await this.persist(profile)
    check()
    return true
  }

  private sync(): Promise<void> {
    if (this.running) return this.running
    const profile = this.profile
    if (!profile || !this.account?.loggedIn || this.paused || this.pendingMigration(profile)) return Promise.resolve()
    if (!navigator.onLine) { this.show('offline'); return Promise.resolve() }
    const generation = this.generation
    const active = () => generation === this.generation && this.profile === profile
    const check = () => { if (!active()) throw new Error('追番同步账号已变化') }
    const task = this.reconcile(profile, check).catch(error => { if (active()) this.fail(error) }).finally(() => {
      if (this.running === task) this.running = undefined
    })
    this.running = task
    return task
  }

  private async sendBatch(profile: Profile, batch: PendingBatch, check: () => void): Promise<number | false> {
    const saved = await window.desktopLibraryApi.write(ownerOf(profile), batch.request)
    check()
    profile.current = {
      ...profile.current, base: typeof saved === 'number' ? batch.expected : batch.before, batch: undefined,
    }
    await this.persist(profile)
    check()
    if (saved === 'too-large') throw new Error('服务器拒收了过大的同步数据（HTTP 413），改动已保存在本机')
    return saved
  }

  private async reconcile(profile: Profile, check: () => void, rebase = true): Promise<void> {
    const api = window.desktopLibraryApi
    const owner = ownerOf(profile)
    const outbox = profile.current.batch
    if (outbox) {
      this.show('syncing', '正在确认上一次的同步进度…')
      await this.sendBatch(profile, outbox, check)
    }
    const changed = !libraryEqual(profile.current.base, profile.current.working)
    const ready = !outbox && !changed && profile.current.initialized && !Object.keys(profile.current.legacyCovers ?? {}).length
    if (!ready) this.show('syncing', '正在读取账号记录…')
    const next = await api.snapshot(owner, ready ? profile.remote : undefined)
    check()
    if (!next) { if (this.status.mode !== 'synced') this.show('synced'); return }
    profile.remote = next
    if (!profile.current.initialized && !await this.migration(profile, next, check)) return
    check()
    const web = desktopRemote(next)
    const known = new Set(next.images)
    for (const name of imagesIn(web)) {
      if (!known.has(name)) continue
      const key = `${profile.origin}:${profile.accountId}:${name}`
      if (this.verifiedImages.has(key)) continue
      await api.image(owner, name, 'get')
      check()
      this.verifiedImages.add(key)
    }
    const merged = mergeLibrary(profile.current.base, profile.current.working, web, next.tombstones)
    profile.current = { ...profile.current, base: web, working: merged.view,
      conflicts: joinConflicts(profile.current.conflicts, merged.conflicts) }
    await this.persist(profile)
    check()
    this.publish(profile)
    const batch = getDesktopBatch(next, web, merged.view)
    const chunks = splitDesktopBatch(batch)
    if (!next.enabled && !chunks.length) chunks.push(batch)
    for (const name of imagesIn(merged.view)) {
      if (known.has(name)) continue
      this.show('syncing', '正在同步妙语截图…')
      await api.image(owner, name, 'put')
      check()
      this.verifiedImages.add(`${profile.origin}:${profile.accountId}:${name}`)
    }
    let rev = next.rev
    for (const [index, chunk] of chunks.entries()) {
      this.show('syncing', chunks.length > 1 ? `正在同步记录 · ${index + 1}/${chunks.length} 批` : '正在同步记录…')
      const before = profile.current.base
      const pending = { request: { ...chunk, baseRev: rev }, expected: desktopBatchResult(before, merged.view, chunk), before }
      profile.current = { ...profile.current, batch: pending }
      await this.persist(profile)
      check()
      const saved = await this.sendBatch(profile, pending, check)
      profile.remote = undefined
      if (!saved) {
        // 旧版本被拒绝后需要从网页的新版本重新合并，不能再次发送同一批旧数据
        if (rebase) return this.reconcile(profile, check, false)
        throw new Error('网页版刚有新的改动，继续同步即可重新合并')
      }
      rev = saved
    }
    const covers = { ...profile.current.legacyCovers }
    for (const [id, name] of Object.entries(covers)) {
      if (profile.current.base.tracks?.[id]) {
        this.show('syncing', '正在同步旧封面…')
        await api.uploadLegacyCover(owner, id, name)
        check()
      }
      delete covers[id]
      profile.current = { ...profile.current, legacyCovers: { ...covers } }
      await this.persist(profile)
      check()
    }
    profile.migration = undefined
    const settled = profile.current.working === merged.view
    if (settled && !libraryEqual(profile.current.base, profile.current.working)) {
      profile.current = { ...profile.current, working: profile.current.base }
      await this.persist(profile)
      check()
      this.publish(profile)
    }
    this.show(settled ? 'synced' : 'syncing')
    if (!settled) {
      window.clearTimeout(this.changeTimer)
      this.changeTimer = window.setTimeout(() => { void this.sync() }, 350)
    }
  }
}

const noRows: Record<string, LibraryRow> = Object.freeze({})
export const desktopLibraryStore = new DesktopLibraryStore()

export const useDesktopLibraryStatus = () => useSyncExternalStore(desktopLibraryStore.subscribe, desktopLibraryStore.getStatus)

export function useDesktopCollection<T extends object>(
  collection: PageCollection, normalize: (raw: unknown) => T[],
): [T[], Dispatch<SetStateAction<T[]>>] {
  const state = useDesktopLibraryStatus()
  const rows = useSyncExternalStore(desktopLibraryStore.subscribe, () => desktopLibraryStore.pageSnapshot(collection))
  const data = useMemo(() => normalize(Object.values(rows)), [rows, normalize])
  return [data, update => desktopLibraryStore.pageChange(collection, update, normalize, state.scope)]
}
