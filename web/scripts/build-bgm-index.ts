import { isArchiveId } from '../shared/archive-id'
// 生成/重建本地动漫索引 bgm_index.db（追番搜索加番的数据源，见 server/bgm/anime-index.ts）。
//
// 用法：
//   cd web && npm run sync:index                                 下最新档（bangumi/Archive，~400MB zip）重建
//   cd web && npm run sync:index -- --file a.jsonlines [--episode-file e.jsonlines] [--relation-file r.jsonlines]
//   cd web && npm run sync:index -- --archive-file archive.zip     用已有归档离线重建，保留输入文件
//                                                                用本地已解压的 jsonlines（测试用，不下载）
//
// 索引**不在 git 里、也不是 build 产物**，`git pull + npm run build` 不会更新它 —— 生产靠 cron 每周跑本脚本，
// 首次部署也必须手跑一次，否则 /api/search 一直 ready=false。
// 本地跑带 HTTPS_PROXY 走 Clash。依赖系统 `unzip`（流式取压缩包里的 subject 文件，不整包落盘解压）。
//
// **原子替换**：先写 `bgm_index.db.tmp`，成了再 rename 覆盖 —— 搜索端要么读旧库、要么读新库，绝不读半成品。
import { explicitEndDate } from '../shared/catalog-planning'
import type { SpecialEpisode } from '../shared/episode-layout'
import '../server/http' // 副作用：EnvHttpProxyAgent，让 fetch 认 HTTPS_PROXY
import { recordRun, seasonReason } from '../server/operation-history'
import { publish } from './merge-bgm'
import Database from 'better-sqlite3'
import { createReadStream, createWriteStream, renameSync, rmSync, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createInterface } from 'node:readline'
import { execFileSync, spawn } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { indexDbPath } from '../server/bgm/anime-index'
import { importAnimeRelations } from './import-anime-relations'

const LATEST_JSON = 'https://raw.githubusercontent.com/bangumi/Archive/master/aux/latest.json'

interface Row {
  bgm_id: number
  name: string
  name_cn: string
  aliases: string
  summary: string
  tags: string
  discoveryTags: string | null
  date: string
  score: number
  nsfw: number
  votes: number
  end_date: string
}

// Bangumi Archive 的 episode.jsonlines：type=0 本篇、1 特别篇，2 起是 OP/ED/PV 等，不算追番进度
type ChapterCounts = { main: number; specials: (SpecialEpisode & { id: number })[] }

// 档里的 infobox 是**原始 wiki 字符串**（跟在线 API 已解析成数组不同），得自己抠「别名」。
// [英文名|Overgeared] 左侧是标签，只有右侧才是可搜索的别名；[装备仔] 则没有标签
function parseAliasesFromWiki(infobox: unknown): string[] {
  if (typeof infobox !== 'string') return []
  const m = infobox.match(/\|\s*别名\s*=\s*(\{[\s\S]*?\}|[^\n|]*)/)
  if (!m) return []
  const raw = m[1].trim()
  if (raw.startsWith('{')) {
    const items = raw.match(/\[([^\]]+)\]/g) ?? []
    return items.map(item => {
      const alias = item.slice(1, -1)
      return alias.slice(alias.indexOf('|') + 1).trim()
    }).filter(Boolean)
  }
  return raw ? [raw] : []
}

// score_details 是 {"1":人数,…,"10":人数}，加起来就是评分人数。全部番剧按评分排序时，
// 一两个人打出的 10 分不能排在几千人打的 9 分前面
function voteCount(details: unknown): number {
  if (!details || typeof details !== 'object') return 0
  return Object.values(details as Record<string, unknown>).reduce<number>((sum, v) => sum + (Number(v) || 0), 0)
}

function indexTags(tags: unknown) {
  const named = (Array.isArray(tags) ? tags : [])
    .map((t: unknown) => {
      if (typeof t === 'string') return { name: t, count: 1 }
      const o = t as { name?: unknown; count?: unknown } | null
      return { name: typeof o?.name === 'string' ? o.name : '', count: Number(o?.count) || 0 }
    })
    .filter(t => t.name)
    .sort((a, b) => b.count - a.count)
    .map(t => t.name)
  // tags 还决定受限可见性，保留原来的前十口径，避免去重或长尾标签改变权限
  const legacy = JSON.stringify(named.slice(0, 10))
  const discovery = JSON.stringify([...new Set(named.map(name => name.trim()).filter(Boolean))])
  return { tags: legacy, discoveryTags: discovery === legacy ? null : discovery }
}

async function indexEpisodes(db: Database.Database, lines: AsyncIterable<string>, animeIds: Set<number>): Promise<Map<number, ChapterCounts>> {
  const counts = new Map<number, ChapterCounts>()
  const insert = db.prepare('INSERT INTO anime_episode (bgm_id, type, sort, episode_id, name, name_cn, airdate, duration) VALUES (?,?,?,?,?,?,?,?)')
  const field = (v: unknown): string => typeof v === 'string' ? v.trim() : ''
  for await (const line of lines) {
    if (!line) continue
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line)
    } catch (error) { throw Error("周档 JSON 损坏", {cause:error}) }
    const type = o.type === '0' ? 0 : o.type === '1' ? 1 : o.type
    if (type !== 0 && type !== 1) continue
    const sid = Number(o.subject_id)
    if (!sid || !animeIds.has(sid)) continue
    let count = counts.get(sid)
    if (!count) counts.set(sid, count = { main: 0, specials: [] })
    const id = Number(o.id) || 0
    const sort = typeof o.sort === 'number' && Number.isFinite(o.sort) ? o.sort : null
    const name = field(o.name), nameCn = field(o.name_cn)
    insert.run(sid, type, sort, id, name, nameCn, field(o.airdate), field(o.duration))
    if (type === 0) count.main++
    else count.specials.push({ id, sort, title: nameCn || name })
  }
  return counts
}

// episodeLines 传的是**工厂**而不是流：两个成员各要一个 unzip 子进程，急切建好的话 episode 那个会从
// 头卡在写满的管道上等我们扫完 subject。用工厂就能等真要用时再 spawn。
async function buildIndex(
  lines: AsyncIterable<string>,
  episodeLines: (() => AsyncIterable<string>) | null,
  relationLines: (() => AsyncIterable<string>) | null = null,
): Promise<void> {
  const start = statSync(indexDbPath,{throwIfNoEntry:false})?.ino
  const tmp = indexDbPath + '.' + process.pid + '.tmp'
  rmSync(tmp, { force: true })
  const db = new Database(tmp)
  try {
    db.pragma('journal_mode = OFF') // 一次性批量建，不需要 WAL / 崩溃恢复，关了更快
    db.pragma('synchronous = OFF')
    db.exec(`
      CREATE TABLE anime (
        bgm_id  INTEGER PRIMARY KEY,
        name    TEXT NOT NULL DEFAULT '',
        name_cn TEXT NOT NULL DEFAULT '',
        aliases TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        tags    TEXT NOT NULL DEFAULT '[]',
        discovery_tags TEXT,
        date    TEXT NOT NULL DEFAULT '',
        end_date TEXT NOT NULL DEFAULT '',
        score   REAL NOT NULL DEFAULT 0,
        -- 本篇集数。0 = 档里数不出来（没有章节数据 / 没扫 episode 文件），**不是**「0 集」；
        -- 有 SP 时手帐仍能记录特别篇；两者都没有才退回条目详情
        eps     INTEGER NOT NULL DEFAULT 0,
        specials TEXT NOT NULL DEFAULT '[]',
        nsfw    INTEGER NOT NULL DEFAULT 0,
        votes   INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE anime_episode (
        bgm_id INTEGER NOT NULL, type INTEGER NOT NULL, sort REAL, episode_id INTEGER NOT NULL,
        name TEXT NOT NULL, name_cn TEXT NOT NULL, airdate TEXT NOT NULL, duration TEXT NOT NULL
      );
    `)
    const ins = db.prepare(
      `INSERT OR REPLACE INTO anime (bgm_id,name,name_cn,aliases,tags,discovery_tags,date,score,nsfw,votes,summary,end_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    const flush = db.transaction((batch: Row[]) => {
      for (const r of batch) ins.run(r.bgm_id, r.name, r.name_cn, r.aliases, r.tags, r.discoveryTags, r.date, r.score, r.nsfw, r.votes, r.summary, r.end_date)
    })

    let batch: Row[] = []
    const animeIds = new Set<number>()
    for await (const line of lines) {
      if (!line) continue
      let o: Record<string, unknown>
      try {
        o = JSON.parse(line)
      } catch (error) { throw Error("周档 JSON 损坏", {cause:error}) }
      if (Number(o.type) !== 2) continue // 只要动画（1漫画 2动画 3音乐 4游戏 6三次元）
      const id = Number(o.id)
      if (!Number.isSafeInteger(id) || id <= 0 || isArchiveId(id)) throw Error('动画 ID 无效')
      if (animeIds.has(id)) {
        flush(batch)
        batch = []
        const prior = db.prepare('SELECT name,name_cn,date FROM anime WHERE bgm_id=?').get(id) as Row
        if (prior.name !== String(o.name ?? '') || prior.name_cn !== String(o.name_cn ?? '') || prior.date !== String(o.date ?? '')) throw Error('周档内同 ID 资料矛盾 '+id)
        continue
      }
      animeIds.add(id)
      batch.push({
        bgm_id: id,
        name: String(o.name ?? ''),
        name_cn: String(o.name_cn ?? ''),
        aliases: JSON.stringify(parseAliasesFromWiki(o.infobox)),
        summary: typeof o.summary === 'string' ? o.summary.trim().slice(0, 20_000) : '',
        ...indexTags(o.tags),
        date: String(o.date ?? ''),
        end_date: explicitEndDate(o.infobox, String(o.date ?? '')),
        score: Number(o.score) || 0,
        nsfw: o.nsfw ? 1 : 0,
        votes: voteCount(o.score_details),
      })
      if (batch.length >= 2000) {
        flush(batch)
        batch = []
      }
    }
    if (batch.length) {
      flush(batch)
    }
    // 目录的篇幅筛选只算本篇；手帐另取 SP，不让「13 集以内」的口径跟着进度条改变
    if (episodeLines) {
      // 周档逐行落到临时库，只把计数与 SP 短标签留在内存，避免常驻几十万集的标题
      db.exec('BEGIN')
      const counts = await indexEpisodes(db, episodeLines(), animeIds)
      db.exec('CREATE INDEX anime_episode_subject ON anime_episode (bgm_id, type, sort, episode_id); COMMIT')
      const upd = db.prepare('UPDATE anime SET eps = ?, specials = ? WHERE bgm_id = ?')
      db.transaction(() => {
        for (const [sid, { main, specials }] of counts) {
          specials.sort((a, b) => (a.sort ?? Infinity) - (b.sort ?? Infinity) || a.id - b.id)
          upd.run(main, JSON.stringify(specials.map(({ sort, title }) => ({ sort, title }))), sid)
        }
      })()
    }

    if (relationLines) await importAnimeRelations(db, relationLines(), animeIds)
    const {added,count} = publish(db,tmp,indexDbPath,start)
    recordRun('index',{at:started,duration:Date.now()-started,added,count,result:'finished',reason:null})
  } finally {
    if (db.open) db.close()
    rmSync(tmp,{force:true})
  }
}

async function downloadDump(): Promise<string> {
  const meta = (await (await fetch(LATEST_JSON)).json()) as { browser_download_url?: string; name?: string; size?: number }
  const url = meta.browser_download_url
  if (!url) throw new Error('latest.json 里没有 browser_download_url')
  const zipPath = join(tmpdir(), `bgm-archive-dump-${process.pid}.zip`)
  console.log(`下载 ${meta.name}（${((meta.size ?? 0) / 1e6).toFixed(0)}MB）…`)
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error('下载失败：HTTP ' + res.status)
  await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), createWriteStream(zipPath))
  console.log(`已下载 → ${zipPath}（${(statSync(zipPath).size / 1e6).toFixed(0)}MB）`)
  return zipPath
}

function zipMembers(zipPath: string): string[] {
  return execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
}

function subjectFileInZip(members: string[]): string {
  const f = members.find((x) => /(^|\/)subject\.jsonlines$/i.test(x))
  if (!f) throw new Error('压缩包里找不到 subject*.jsonlines，实际文件：' + members.join(', '))
  return f
}

// episode 文件缺失**不致命**：集数整列留 0，加番时退回在线详情。所以返回 null 而不是抛错。
function episodeFileInZip(members: string[]): string | null {
  return members.find((x) => /(^|\/)episode\.jsonlines$/i.test(x)) ?? null
}

async function* unzipLines(zipPath: string, inner: string): AsyncIterable<string> {
  // unzip -p：把压缩包里指定文件的内容直接吐到 stdout（流式，不落盘），逐行喂给解析
  const child = spawn('unzip', ['-p', zipPath, inner])
  let stderr = ''
  child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-2000) })
  const finished = new Promise<Error | null>(resolve => {
    child.once('error', error => resolve(error))
    child.once('close', code => resolve(code === 0 ? null : new Error(`解压 ${inner} 失败（${code}）：${stderr}`)))
  })
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  try {
    for await (const line of reader) yield line
    const error = await finished
    if (error) throw error
  } finally { reader.close(); if (child.exitCode === null) child.kill() }
}

async function main(): Promise<void> {
  const i = process.argv.indexOf('--file')
  if (i >= 0 && process.argv[i + 1]) {
    const path = process.argv[i + 1]
    const j = process.argv.indexOf('--episode-file')
    const epPath = j >= 0 ? process.argv[j + 1] : undefined
    const k = process.argv.indexOf('--relation-file')
    const relationPath = k >= 0 ? process.argv[k + 1] : undefined
    if (k >= 0 && !relationPath) throw new Error('--relation-file 需要文件路径')
    console.log(`用本地文件 ${path}${epPath ? ` + ${epPath}` : '（无 episode 档，集数留空）'}（跳过下载）`)
    await buildIndex(
      createInterface({ input: createReadStream(path), crlfDelay: Infinity }),
      epPath ? () => createInterface({ input: createReadStream(epPath), crlfDelay: Infinity }) : null,
      relationPath ? () => createInterface({ input: createReadStream(relationPath), crlfDelay: Infinity }) : null,
    )
    return
  }
  const archiveArg = process.argv.indexOf('--archive-file')
  const suppliedArchive = archiveArg >= 0 ? process.argv[archiveArg + 1] : undefined
  if (archiveArg >= 0 && !suppliedArchive) throw new Error('--archive-file 需要文件路径')
  const zip = suppliedArchive ?? await downloadDump()
  const members = zipMembers(zip)
  const inner = subjectFileInZip(members)
  const epInner = episodeFileInZip(members)
  const relationInner = members.find(x => /(^|\/)subject[-_]relations\.jsonlines$/i.test(x)) ?? null
  console.log(`解压取 ${inner}${epInner ? ` + ${epInner}` : '（压缩包里没有 episode 档，集数留空）'}`)
  await buildIndex(unzipLines(zip, inner), epInner ? () => unzipLines(zip, epInner) : null, relationInner ? () => unzipLines(zip, relationInner) : null)
  if (!suppliedArchive) rmSync(zip, { force: true })
}

const started = Date.now()
main().catch((e) => {
  recordRun('index',{at:started,duration:Date.now()-started,added:0,count:0,result:'failed',reason:seasonReason(e)})

  console.error('构建索引失败：', e instanceof Error ? e.message : e)
  process.exit(1)
})
