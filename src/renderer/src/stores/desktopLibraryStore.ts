import { useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react'
import {
  libraryEqual, mergeLibrary, type DesktopAccount, type DesktopAccountScope, type DesktopCredentials, type DesktopDataEnvironment,
  type DesktopLibraryJournal, type DesktopLibrarySnapshot, type DesktopRegistration,
  type Library, type LibraryConflict, type LibraryRow,
} from '../../../../web/shared/desktop-library'
import { animeTrackStore, normalizeTracks } from './animeTrackStore'
import { recommendationStore, normalizeRecommendations } from './recommendationStore'
import {
  decodeLegacy, desktopRemote, getDesktopBatch, imagesIn, legacyCoverRefs, legacyKeys, pageRows, rowsOf, trackList, trackRows,
  type PageCollection,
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
  legacyReadFailed?: boolean
  legacyDeferred?: boolean
  migration?: { local: number; web: number; legacy: number }
  conflicts: LibraryConflict[]
}

type OldFiles = Awaited<ReturnType<Window['desktopLibraryApi']['legacy']>>
interface Migration {
  source: { local: Record<string, string>; legacy: OldFiles }
  local: Library
  legacy: Library
  legacyImages: LibraryRow
  covers: [string, string][]
  digest?: string
}
interface Profile extends DesktopAccountScope {
  username: string
  current: DesktopLibraryJournal
  owner: boolean | null
  remote?: DesktopLibrarySnapshot
  migration?: Migration
  confirmedMigration: boolean
  reviewLegacy?: boolean
  skipLegacy?: boolean
  legacyReadFailed?: boolean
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
  private foregroundTimer?: number
  private published?: Library
  private readonly localPages = new Map<string, Record<string, LibraryRow>>()
  private readonly listeners = new Set<() => void>()
  private readonly verifiedImages = new Set<string>()
  private applying = false

  getStatus = (): Status => this.status
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void { for (const listener of this.listeners) listener() }

  private show(mode: Mode, detail?: string, migration?: Status['migration']): void {
    const p = this.profile
    this.status = {
      mode, detail, migration, conflicts: p?.current.conflicts ?? [],
      username: this.account?.username, origin: this.account?.origin, environment: this.account?.environment,
      scope: p ? `${p.origin}:${p.accountId}` : mode === 'local' ? `local:${this.account?.origin ?? ''}` : 'starting',
      legacyReadFailed: p?.legacyReadFailed, legacyDeferred: p?.current.legacyDeferred,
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
    const offline = () => { if (this.profile && this.account?.loggedIn) this.show('offline') }
    window.addEventListener('focus', focus)
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', focus)
    transition()
    return () => {
      this.generation++
      window.clearTimeout(this.changeTimer)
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
    this.paused = false
    this.networkPaused = false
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
        owner: saved.legacyOwned, remote: opened ?? undefined, confirmedMigration: false,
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
    const detail = String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    this.paused = true
    const disconnected = !navigator.onLine || /ERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED)/.test(detail)
    this.networkPaused = disconnected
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
      const existing = normalize(Object.values(this.pageSnapshot(collection)))
      const rows = pageRows(collection, typeof action === 'function' ? action(existing) : action)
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
    this.paused = false
    this.networkPaused = false
    if (!this.profile) { void this.switchAccount(); return }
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

  confirm = (): void => {
    if (this.profile) this.profile.confirmedMigration = true
    this.resume()
  }

  retryLegacy = (): void => {
    const profile = this.profile
    if (!profile || !this.account?.loggedIn || this.running) return
    if (profile.current.initialized && !libraryEqual(profile.current.base, profile.current.working)) {
      this.show('error', '请先完成本机改动的同步，再检查旧记录')
      return
    }
    profile.reviewLegacy = true
    profile.skipLegacy = false
    profile.migration = undefined
    profile.confirmedMigration = false
    this.resume()
  }

  deferLegacy = (): void => {
    const profile = this.profile
    if (!profile?.legacyReadFailed) return
    profile.legacyReadFailed = false
    profile.skipLegacy = true
    profile.reviewLegacy = false
    profile.migration = undefined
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
    if (!profile.migration) {
      let legacy: OldFiles = {}
      let digest: string | undefined
      let old: ReturnType<typeof decodeLegacy>
      try {
        if (!profile.skipLegacy && (profile.owner !== false || profile.reviewLegacy)) {
          legacy = await window.desktopLibraryApi.legacy(ownerOf(profile))
          check()
        }
        if (Object.keys(legacy).length) {
          const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(legacy)))
          digest = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('')
          if (snapshot.privateData.imports?.[digest]) legacy = {}
        }
        old = decodeLegacy(legacy)
        check()
        profile.legacyReadFailed = false
      } catch (error) {
        check()
        profile.legacyReadFailed = true
        this.fail(error)
        return false
      }
      const local: Record<string, string> = {}
      if (profile.owner !== false && !profile.current.initialized) {
        for (const key of Object.values(legacyKeys)) {
          const value = localStorage.getItem(this.localKey(key))
          if (value !== null) local[key] = value
        }
      }
      const parsed = (key: string): unknown => local[key] === undefined ? [] : JSON.parse(local[key])
      const tracks = normalizeTracks(parsed(legacyKeys.tracks))
      const data = trackRows(tracks) as Library
      data.recommendations = rowsOf(normalizeRecommendations(parsed(legacyKeys.recommendations)))
      for (const collection of ['homework', 'jjc', 'pjjc', 'classic', 'log', 'miaoyu'] as const) {
        data[collection] = pageRows(collection, parsed(legacyKeys[collection]))
      }
      profile.migration = { source: { local, legacy }, local: data, legacy: old.data, legacyImages: old.images,
        covers: [...legacyCoverRefs(tracks), ...old.covers], digest }
    }
    const migration = profile.migration
    const localCount = count(migration.local) + (profile.current.initialized ? 0 : count(profile.current.working))
    const legacyCount = count(migration.legacy)
    const web = desktopRemote(snapshot)
    if ((localCount || legacyCount) && !profile.confirmedMigration) {
      this.show('migration', undefined, { local: localCount, web: count(web), legacy: legacyCount })
      return false
    }
    let covers = profile.current.legacyCovers
    if (localCount || legacyCount) {
      this.show('syncing')
      const archived = await window.desktopLibraryApi.backup(ownerOf(profile), { ...migration.source, web: snapshot, draft: profile.current.working },
        [...imagesIn(migration.local), ...imagesIn(profile.current.working)], true, migration.covers)
      check()
      covers = { ...covers, ...archived }
      await window.desktopLibraryApi.claim(ownerOf(profile))
      check()
      const cached = new Set(snapshot.images)
      for (const name of imagesIn(migration.legacy)) {
        const image = migration.legacyImages[name]
        if (typeof image !== 'string' || cached.has(name)) continue
        await window.desktopLibraryApi.cacheLegacyImage(ownerOf(profile), name, image)
        check()
      }
    }
    const fromDevice = mergeLibrary({}, profile.current.initialized ? {} : profile.current.working, migration.local, {}, true)
    const oldAndDevice = mergeLibrary({}, migration.legacy, fromDevice.view, {}, true)
    const merged = mergeLibrary({}, oldAndDevice.view, web, snapshot.tombstones, true)
    if (legacyCount && migration.digest) (merged.view.imports ??= {})[migration.digest] = { imported: true }
    profile.reviewLegacy = false
    profile.current = { ...profile.current, initialized: true, base: web, working: merged.view, legacyCovers: covers,
      legacyDeferred: profile.skipLegacy || undefined,
      conflicts: joinConflicts(profile.current.conflicts, joinConflicts(fromDevice.conflicts, joinConflicts(oldAndDevice.conflicts, merged.conflicts))) }
    await this.persist(profile)
    check()
    return true
  }

  private sync(): Promise<void> {
    if (this.running) return this.running
    const profile = this.profile
    if (!profile || !this.account?.loggedIn || this.paused) return Promise.resolve()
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

  private async reconcile(profile: Profile, check: () => void): Promise<void> {
    const api = window.desktopLibraryApi
    const owner = ownerOf(profile)
    const outbox = profile.current.batch
    if (outbox) {
      const saved = await api.write(owner, outbox.request)
      check()
      profile.current = { ...profile.current, base: saved ? outbox.expected : outbox.before, batch: undefined }
      await this.persist(profile)
      check()
    }
    const changed = !libraryEqual(profile.current.base, profile.current.working)
    const ready = !outbox && !changed && profile.current.initialized && !profile.reviewLegacy && !Object.keys(profile.current.legacyCovers ?? {}).length
    const next = await api.snapshot(owner, ready ? profile.remote : undefined)
    check()
    if (!next) { if (this.status.mode !== 'synced') this.show('synced'); return }
    profile.remote = next
    if ((!profile.current.initialized || profile.reviewLegacy) && !await this.migration(profile, next, check)) return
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
    for (const name of imagesIn(merged.view)) {
      if (known.has(name)) continue
      const legacy = profile.migration?.legacyImages[name]
      await api.image(owner, name, 'put', typeof legacy === 'string' ? legacy : undefined)
      check()
      this.verifiedImages.add(`${profile.origin}:${profile.accountId}:${name}`)
    }
    if (!next.enabled || batch.data.length || batch.deletedIds.length || batch.playbackChanges.length || batch.privateChanges.length) {
      profile.current = { ...profile.current, batch: { request: batch, expected: merged.view, before: web } }
      await this.persist(profile)
      check()
      const saved = await api.write(owner, batch)
      check()
      profile.current = { ...profile.current, base: saved ? merged.view : web, batch: undefined }
      await this.persist(profile)
      check()
      profile.remote = undefined
      this.publish(profile)
      if (!saved) {
        this.show('syncing')
        return
      }
    } else {
      await this.persist(profile)
      check()
      this.publish(profile)
    }
    const covers = { ...profile.current.legacyCovers }
    for (const [id, name] of Object.entries(covers)) {
      if (profile.current.base.tracks?.[id]) {
        await api.uploadLegacyCover(owner, id, name)
        check()
      }
      delete covers[id]
      profile.current = { ...profile.current, legacyCovers: { ...covers } }
      await this.persist(profile)
      check()
    }
    profile.migration = undefined
    this.show(libraryEqual(profile.current.base, profile.current.working) ? 'synced' : 'syncing')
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
