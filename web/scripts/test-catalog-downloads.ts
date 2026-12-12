import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { unzipSync } from 'fflate'
import type { Locator } from 'playwright'
import { createAgentUiFixture } from './agent-ui-fixture'
import { completeEpisodeFiles, episodeDownloadResolver, type DownloadLink, type DownloadResults, type ManualDownloads } from '../shared/catalog-downloads'

process.env.AGENT_UI_FIXTURE = '1'
process.env.NODE_ENV = 'test'
const fixture = await createAgentUiFixture()
process.env.FEEDBACK_ADMIN_USER_IDS = String(fixture.alice)
const addTrack = fixture.db.prepare('INSERT INTO tracks(user_id,bgm_id,title,title_cn,episode,total_episodes,created_at,updated_at) VALUES(?,?,?,?,1,3,?,?)')
const stamp = Date.now()
for (const [id, name] of [[7101, '银河之旅'], [-7112, '手动记录']] as const) addTrack.run(fixture.alice, id, name, name, stamp, stamp)
fixture.db.prepare('UPDATE tracks SET cover=?, bgm_tags=?, aliases=?, air_date=?, score=8').run('/fixture.webp', '["TV"]', '["别名"]', '2023-10-01')
const calendarItem = (id: number, title: string) => ({ id, name: title, name_cn: title, url: '', airDate: '2023-07-01', episodes: 3, score: 8, cover: '' })
const today = new Date().getDay() || 7
const week = Array.from({ length: 7 }, (_, i) => ({
  id: i + 1, label: '星期' + '一二三四五六日'[i],
  items: i + 1 === today ? [calendarItem(7110, '周历新番'), calendarItem(7104, '隐藏作品')] : [],
}))
await writeFile(join(process.env.DATA_DIR!, 'calendar-cache.json'), JSON.stringify({ at: Date.now(), data: week }))
const { recordSeason } = await import('../server/bgm/calendar-history')
recordSeason([{ id: 1, label: '星期一', items: [calendarItem(7111, '往期新番'), calendarItem(7104, '隐藏作品')] }], Date.UTC(2023, 6, 6))
const { saveSearchAddition } = await import('../server/bgm/search-additions')
saveSearchAddition({ bgmId: 7113, name: 'Online Subject', nameCn: '在线加番', date: '2023-10-01', score: 0 })
const indexPath = join(process.env.DATA_DIR!, 'bgm_index.db')
const film = { id: 2968, title: '名侦探柯南 计时引爆摩天楼', original: '名探偵コナン 時計じかけの摩天楼', aliases: ['名侦探柯南 引爆摩天楼', '名侦探柯南M1'] }
function seedIndex(): void {
  const db = new Database(indexPath)
  db.exec('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)')
  db.exec("DROP TABLE IF EXISTS anime; CREATE TABLE anime(bgm_id INTEGER PRIMARY KEY, name TEXT, name_cn TEXT, aliases TEXT, summary TEXT, tags TEXT, score REAL, date TEXT, eps INTEGER, nsfw INTEGER)")
  const insert = db.prepare('INSERT INTO anime VALUES(?,?,?,?,?,?,?,?,?,?)')
  for (const [id, title, alias] of [[7101, '银河之旅', '银河旅行'], [7102, '星际旅人', 'Star Voyage'], [7103, '未收录作品', 'No Release'], [7104, '隐藏作品', 'Hidden'], [7105, '银河之旅 第二季', 'Galaxy S02'], [7106, '银河之旅', '1998 Galaxy']] as const) {
    insert.run(id, alias, title, JSON.stringify([alias]), '用于下载入口验收', '["TV"]', id === 7103 ? 9.2 : 8, id === 7106 ? '1998-04-03' : '2023-10-01', id === 7103 ? 161 : 3, Number(id === 7104))
  }
  insert.run(film.id, film.original, film.title, JSON.stringify(film.aliases), '', '["剧场版"]', 8, '1997-04-19', 1, 0)
  db.close()
}
seedIndex()
const calls: URL[] = []
let failure = 0, detailFailure = false
const magnet = (hash: string): string => `magnet:?xt=urn:btih:${hash}`
const row = (n: number, title: string, id?: number) => ({ provider: 'dmhy', providerId: String(n), title, subjectId: id, type: '动画', magnet: magnet(n.toString(16).padStart(40, '0')), href: `https://example.org/release/${n}` })
const bundle = { ...row(1, '[字幕组] 银河之旅 [01-03 Fin]', 7101), magnet: magnet('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA') }
const releases = [
  bundle, { ...bundle, magnet: magnet('0'.repeat(40)), provider: 'moe' }, row(2, '[字幕组] 银河之旅 [02][简日]', 7101),
  row(3, '[字幕组] 银河之旅 [01-02 Fin]', 7101), row(4, '银河之旅 TV + 剧场版 + 漫画', 7101),
]
const wrongMovie = row(47, '[发布组][名侦探柯南M16][第十一名前锋 特典][720P]')
const filmReleases = [
  row(41, '[发布组][名侦探柯南][剧场版1 计时引爆摩天楼][1080P]'),
  row(42, '【发布组】【名探偵コナン】【劇場版】【01】【計時引爆摩天樓/時計じかけの摩天楼】【BDRip】'),
]
const customWord = '摩天楼重扫版'
const customTerms = [customWord, 'T + A & B']
const keywordCandidate = row(51, `[发布组] ${customWord} - 02 [1080P]`)
const keywordConfirmed = row(52, `[发布组] ${customWord} - 01 [1080P]`, film.id)
const keywordNext = row(53, `[另一发布组] ${customWord} [BDRip]`)
const feedTitle = '[ANi] 銀河之旅 - 02 [1080P][CHT].mp4'
const feed = (title: string, n: number) => `<item><title><![CDATA[${title}]]></title><link>https://resources.ani.rip/2023-10/${n}?d=mp4</link></item>`
const mikanTitle = '[蜜柑组][银河之旅][01-03TV全集][1080P]'
const mikanHash = 'a'.repeat(40), sequelHash = 'b'.repeat(40)
const mikanRow = (name: string, hash: string) => `<tr class="js-search-results-row"><td><a href="/Home/Episode/${hash}">${name}</a><a class="js-magnet" data-clipboard-text="${magnet(hash)}">磁力</a><a href="/Download/20261203/${hash}.torrent">种子</a></td></tr>`
const fileUrl = (episode: number) => `https://media.example.org/episodes/ep${String(episode).padStart(3, '0')}.mp4`
const fileBytes = (episode: number) => Buffer.from(`catalog archive episode ${episode}`)
let archiveFailureAt = 0, redirectArchive = false
globalThis.fetch = async input => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  calls.push(url)
  if (url.hostname === 'api.bgm.tv' && url.pathname === '/v0/subjects/7102') return Response.json({ id: 7102, name: 'Star Voyage', name_cn: '星际旅人', date: '2023-10-01', eps: 3 })
  if (url.hostname === 'api.ani.rip') return new Response(`<rss><channel>${feed(feedTitle, 2)}${feed('[ANi] 銀河之旅 第二季 - 02 [1080P].mp4', 9)}</channel></rss>`)
  if (url.hostname === 'mikanani.kas.pub') {
    if (url.pathname === `/Home/Episode/${mikanHash}`) return new Response(`<a href="https://pan.baidu.com/s/OutsideDescription">广告</a><div class="episode-desc"><p>百度网盘 https://pan.baidu.com/s/CloudFixture</p><p>提取码：d123</p><a href="https://pan.quark.cn/s/QuarkFixture">夸克网盘</a></div>`)
    assert.equal(url.pathname, '/Home/Search')
    const html = url.searchParams.get('searchstr') === '银河之旅' ? mikanRow(mikanTitle, mikanHash) + mikanRow('[蜜柑组][银河之旅 第二季][01-03TV全集]', sequelHash) : ''
    return new Response(`<html><body>搜索结果<table>${html}</table></body></html>`)
  }
  if (url.hostname === 'media.example.org') {
    const episode = Number(url.pathname.match(/ep(\d+)\.mp4$/)?.[1])
    if (redirectArchive) return new Response(null, { status: 302, headers: { Location: 'https://127.0.0.1/secret.mp4' } })
    if (episode === archiveFailureAt) return new Response('upstream busy', { status: 503 })
    const bytes = fileBytes(episode)
    return new Response(bytes, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) } })
  }
  assert.equal(url.hostname, 'api.animes.garden')
  if (failure || (detailFailure && url.pathname.startsWith('/detail/'))) return Response.json({ code: 'SOURCE_WINDOW', message: '合成来源暂停查询' }, { status: failure || 503, headers: { 'Retry-After': '900' } })
  if (url.pathname.startsWith('/detail/')) {
    const files = [1, 2, 3].map(n => ({ name: `[字幕组] 银河之旅 [01-03]/银河之旅 - 0${n} [1080p].mkv` }))
    return Response.json({ status: 'OK', detail: { files, hasMoreFiles: url.pathname.endsWith('/3'), magnets: [{ name: '会员专用链接', url: 'https://example.org/locked.torrent' }] } })
  }
  const q = url.searchParams
  const second = q.get('page') === '2'
  const customSearch = q.getAll('include').includes(customWord)
  const items = customSearch ? (second ? [keywordNext] : [keywordCandidate, keywordConfirmed])
    : q.get('subject') === '7101' ? (second ? [row(5, '银河之旅 [01]', 7101)] : releases)
    : q.get('subject') === '104' ? [row(31, '公开原名 S02 - 01', 104), row(32, '未核实的同名发布', 0)]
    : q.getAll('include').includes('计时引爆摩天楼') ? [
      ...filmReleases, wrongMovie, row(43, '[发布组][名侦探柯南][剧场版1 计时引爆摩天楼][预告]'),
      row(44, '[发布组][其他动画][计时引爆摩天楼][1080P]'),
      row(45, '[发布组][名侦探柯南][计时引爆摩天楼之后][1080P]'),
      row(46, '[发布组][名侦探柯南][剧场版1 计时引爆摩天楼][1998]'),
    ]
    : q.getAll('include').includes('名侦探柯南M1') ? [wrongMovie]
    : q.getAll('include').includes('周历新番') ? [row(33, '周历新番 - 01 [1080p]')]
    : q.getAll('include').includes('往期新番') ? [row(34, '往期新番 - 01 [1080p]')]
    : q.getAll('include').includes('Online Subject') ? [row(35, 'Online Subject - 01 [1080p]')]
    : q.getAll('include').includes('Star Voyage') ? [
      row(11, '[字幕组] Star Voyage - 01 [1080p]'), row(12, '[组] Star Voyage S02 - 01 [1080p]'),
      row(13, '星际旅人 TV + 剧场版 + 音乐'), row(14, '星际旅人', 999), row(15, '星际旅人 剧场版 - 01'),
      row(16, 'Star Voyage (2019) - 01'), row(17, 'Star Voyage 外传 - 02'),
    ] : []
  return Response.json({ status: 'OK', resources: items, pagination: { complete: second || (!customSearch && q.get('subject') !== '7101') } })
}
const get = (id: number, suffix = '', init?: RequestInit) => fixture.originalFetch(`${fixture.origin}/api/catalog/${id}/downloads${suffix}`, init)
const list = async (id: number, source: string): Promise<DownloadResults> => {
  const res = await get(id, '?source=' + source)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  return res.json()
}
const login = async (who: string) => (await fixture.originalFetch(fixture.origin + '/__agent-test/login/' + who, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]
const put = (id: number, data: ManualDownloads, cookie = '', suffix = '') => get(id, suffix, { method: 'PUT', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(data) })
const link: DownloadLink = { id: randomUUID(), title: '简繁字幕整季包', kind: 'file', url: 'https://example.org/season.zip', group: 'season', first: null, last: null, quality: '1080p' }
const empty: ManualDownloads = { revision: '', links: [] }

if (process.argv.includes('--serve')) {
  console.log(`DOWNLOAD_FIXTURE ${fixture.origin}`)
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => { void fixture.close().then(() => process.exit(0)) })
} else if (process.argv.includes('--browser')) {
  const { chromium } = createRequire(import.meta.url)(process.env.DOWNLOAD_BROWSER_MODULE || 'playwright') as typeof import('playwright')
  const browser = await chromium.launch({ executablePath: process.env.DOWNLOAD_CHROME_BIN, headless: true })
  try {
    const context = await browser.newContext({ viewport: { width: 1180, height: 840 } })
    await context.addInitScript(`{
      let clipboard = ''
      Object.defineProperty(navigator, 'clipboard', { value: {
        async readText() { return clipboard },
        async writeText(text) { clipboard = text },
      } })
    }`)
    const payload = Buffer.from('catalog download fixture')
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.hostname === 'resources.ani.rip') return route.fulfill({ status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Disposition': 'attachment; filename="episode-02.mp4"' }, body: payload })
      return url.origin === fixture.origin || url.protocol !== 'https:' ? route.continue() : route.abort()
    })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    const lookups: URL[] = []
    page.on('request', request => {
      const url = new URL(request.url())
      if (/^\/api\/catalog\/\d+\/downloads$/.test(url.pathname)) lookups.push(url)
    })
    const downloadButton = (name: string) => page.getByRole('button', { name: `下载《${name}》的资源`, exact: true }).first()
    async function openFrom(button: Locator, title: string, release: string, id: number, canEdit: boolean, options: { seasonKey?: string; returnTo?: Locator; keyboard?: boolean } = {}): Promise<void> {
      const start = lookups.length
      if (options.keyboard) {
        assert(await button.evaluate(el => el === document.activeElement), '键盘应能从「更多」走到下载')
        await page.keyboard.press('Enter')
      } else await button.click()
      const panel = page.locator('dialog.catalog-details[open]')
      await panel.getByRole('heading', { name: title, exact: true }).waitFor()
      await panel.getByText(release, { exact: true }).waitFor()
      await panel.getByText('正在查找下载资源…').waitFor({ state: 'hidden' })
      assert.equal(await panel.getByRole('button', { name: '补充链接' }).count(), Number(canEdit))
      assert.deepEqual(lookups.slice(start).map(u => [u.pathname, u.searchParams.get('source') ?? 'manual', u.searchParams.get('season')]).sort(),
        ['ani', 'garden', 'manual', 'mikan'].map(source => [`/api/catalog/${id}/downloads`, source, options.seasonKey ?? null]))
      await page.keyboard.press('Escape')
      assert(await panel.isVisible())
      await panel.getByRole('button', { name: '关闭下载资源' }).click()
      await panel.waitFor({ state: 'detached' })
      assert(await (options.returnTo ?? button).evaluate(el => el === document.activeElement), '关闭后焦点应回到卡片上的触发入口')
    }
    async function withinCard(button: Locator): Promise<void> {
      await button.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }))
      await button.click({ trial: true })
      assert(await button.evaluate(el => {
        const card = el.closest('article')!.getBoundingClientRect()
        const rect = el.getBoundingClientRect()
        return rect.left >= card.left && rect.right <= card.right && el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      }), '下载按钮须在卡片内且可点')
    }
    async function assertNoHover(button: Locator): Promise<void> {
      await button.scrollIntoViewIfNeeded()
      await page.mouse.move(0, 0)
      const appearance = () => button.evaluate(async el => {
        const style = getComputedStyle(el)
        void style.transform
        await Promise.all(el.getAnimations().map(animation => animation.finished))
        return [style.backgroundColor, style.borderColor, style.color, style.boxShadow, style.transform]
      })
      const idle = await appearance()
      assert.notEqual(idle[0], 'rgba(0, 0, 0, 0)', '卡片下载入口常态就有底色')
      await button.hover()
      assert.deepEqual(await appearance(), idle, '悬停不改变下载入口的常态设计')
    }
    await page.goto(fixture.origin + '/#/anime')
    const rated = page.locator('.poster').filter({ has: page.getByRole('button', { name: '查看 未收录作品 的简介' }) })
    const ratedDownload = downloadButton('未收录作品')
    for (const width of [1470, 390, 360, 320]) {
      await page.setViewportSize({ width, height: 840 })
      await withinCard(ratedDownload)
      const meta = rated.locator('.poster-ep')
      assert.match(await meta.textContent() ?? '', /161\s*集.*★\s*9\.2/)
      assert(await meta.evaluate(async el => {
        await document.fonts.ready
        const range = document.createRange()
        range.selectNodeContents(el)
        const rects = Array.from(range.getClientRects())
        return rects.length > 0 && rects.every(r => Math.abs(r.top - rects[0].top) < 3 && r.right <= el.closest('article')!.getBoundingClientRect().right)
      }), `${width}px：年份、三位数集数与评分都要完整排在一行`)
      const related = await rated.getByRole('button', { name: '相关作品' }).boundingBox()
      const entry = await ratedDownload.boundingBox()
      assert(related && entry && related.x + related.width <= entry.x + 1 && Math.abs(related.y - entry.y) < 2, '下载与相关作品并排，不挤占评分行')
    }
    await page.setViewportSize({ width: 1180, height: 840 })
    await assertNoHover(ratedDownload)
    const title = page.getByRole('button', { name: '查看 银河之旅 的简介', exact: true }).first()
    await title.click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '下载资源' }).waitFor()
    assert.equal(lookups.length, 0)
    await dialog.getByRole('button', { name: '下载资源' }).click()
    await dialog.getByRole('heading', { name: '整季合集' }).waitFor()
    await dialog.getByText('按 Bangumi 编号 7101 搜索', { exact: true }).waitFor()
    const cloudRow = dialog.getByRole('listitem').filter({ hasText: mikanTitle })
    await cloudRow.getByRole('link', { name: '百度网盘', exact: true }).waitFor()
    assert.equal(await cloudRow.getByRole('link', { name: '百度网盘', exact: true }).getAttribute('href'), 'https://pan.baidu.com/s/CloudFixture?pwd=d123')
    assert.match(await cloudRow.innerText(), /提取码\s*d123/)
    assert.equal(await cloudRow.getByRole('link', { name: '下载种子' }).count(), 1)
    if (process.env.DOWNLOAD_SCREENSHOT_DIR) await dialog.screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, 'download-shares-desktop.png') })
    assert.equal(await dialog.getByRole('button', { name: '补充链接' }).count(), 0)
    const coverageHints = [
      ['混合收录', '一个包里有多季，或正片附带剧场版、特典等'],
      ['其他发布', '单独的特典、预告，或无法确认包含哪些集的资源'],
    ] as const
    for (const [name, description] of coverageHints) {
      const group = dialog.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) })
      await group.getByText(description, { exact: true }).waitFor()
    }
    const season = dialog.locator('section').filter({ has: page.getByRole('heading', { name: '整季合集' }) })
    assert.equal(await dialog.getByText('打开下载器', { exact: true }).count(), 0)
    assert.equal(await dialog.locator('a[href^="magnet:"]').count(), 0)
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '')
    await season.getByRole('button', { name: '复制磁力', exact: true }).click()
    await season.getByRole('button', { name: '已复制磁力', exact: true }).waitFor()
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^magnet:\?xt=urn:btih:/)
    console.log('PASS magnets are copied only on click and have no client-launch link')
    const file = dialog.getByRole('link', { name: '下载文件' })
    if (process.env.DOWNLOAD_SCREENSHOT_DIR) await dialog.screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, 'downloads-desktop.png') })
    const download = page.waitForEvent('download')
    await file.click()
    const result = await download
    assert.equal(result.suggestedFilename(), 'episode-02.mp4')
    assert.deepEqual(await readFile((await result.path())!), payload)
    await dialog.getByRole('button', { name: '更多 AnimeGarden 发布' }).click()
    await dialog.getByText('银河之旅 [01]', { exact: true }).waitFor()
    await dialog.getByLabel('按集筛选').fill('2')
    assert.equal(await dialog.getByText('银河之旅 [01]', { exact: true }).count(), 0)
    await dialog.getByRole('button', { name: '返回简介' }).click()
    await dialog.getByRole('heading', { name: '简介', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '返回列表' }).click()
    assert(await title.evaluate(el => el === document.activeElement))
    await openFrom(downloadButton('银河之旅'), '银河之旅', bundle.title, 7101, false)
    const beforeCalendar = lookups.length
    await page.goto(fixture.origin + '/#/')
    const current = downloadButton('周历新番')
    await withinCard(current)
    await assertNoHover(current)
    assert.equal(lookups.length, beforeCalendar)
    if (process.env.DOWNLOAD_SCREENSHOT_DIR) await current.locator('xpath=ancestor::article').screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, 'entry-calendar-desktop.png') })
    await openFrom(current, '周历新番', '周历新番 - 01 [1080p]', 7110, false)
    await page.setViewportSize({ width: 360, height: 740 })
    await page.getByRole('button', { name: '纵向', exact: true }).click()
    await page.getByRole('textbox', { name: '在本季周历里搜索番名' }).fill('周历新')
    await withinCard(current)
    if (process.env.DOWNLOAD_SCREENSHOT_DIR) await current.locator('xpath=ancestor::article').screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, 'entry-calendar-mobile.png') })
    await openFrom(current, '周历新番', '周历新番 - 01 [1080p]', 7110, false)
    assert.equal(await page.getByRole('textbox', { name: '在本季周历里搜索番名' }).inputValue(), '周历新')
    assert.equal(await page.getByRole('button', { name: '纵向', exact: true }).getAttribute('aria-pressed'), 'true')
    const beforeHistory = lookups.length
    await page.goto(fixture.origin + '/#/history?s=2023-07')
    const archived = downloadButton('往期新番')
    await withinCard(archived)
    assert.equal(lookups.length, beforeHistory)
    await openFrom(archived, '往期新番', '往期新番 - 01 [1080p]', 7111, false, { seasonKey: '2023-07' })

    await page.goto(fixture.browserOrigin + '/__agent-test/login/bob')
    await page.goto(fixture.browserOrigin + '/#/anime')
    await page.setViewportSize({ width: 390, height: 840 })
    await downloadButton(film.title).click()
    await dialog.getByText(filmReleases[0].title, { exact: true }).waitFor()
    const currentKeywords = dialog.getByRole('list', { name: '当前搜索关键词' })
    await currentKeywords.getByText('计时引爆摩天楼', { exact: true }).waitFor()
    const beforeKeywords = lookups.length
    await dialog.getByRole('button', { name: '修改关键词', exact: true }).click()
    const keywordEditor = dialog.getByRole('textbox', { name: '关键词', exact: true })
    assert((await keywordEditor.inputValue()).split('\n').includes('计时引爆摩天楼'))
    assert(await keywordEditor.evaluate(el => {
      const container = el.closest('.download-search')!
      return container.scrollWidth <= container.clientWidth
    }))
    await keywordEditor.fill('')
    await dialog.getByRole('button', { name: '搜索', exact: true }).click()
    await dialog.getByText('请填写关键词', { exact: true }).waitFor()
    await keywordEditor.fill(customTerms.join('\n'))
    assert.equal(lookups.length, beforeKeywords)
    if (process.env.DOWNLOAD_SCREENSHOT_DIR) await dialog.screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, 'download-keywords-mobile.png') })
    await dialog.getByRole('button', { name: '搜索', exact: true }).click()
    const keywordCandidates = dialog.getByRole('region', { name: '关键词候选' })
    await keywordCandidates.getByText(keywordCandidate.title, { exact: true }).waitFor()
    assert.equal(await keywordCandidates.getByText(keywordConfirmed.title, { exact: true }).count(), 0)
    assert.deepEqual(await currentKeywords.getByRole('listitem').allTextContents(), customTerms)
    await dialog.getByRole('button', { name: '更多 AnimeGarden 发布' }).click()
    await keywordCandidates.getByText(keywordNext.title, { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '恢复自动搜索', exact: true }).click()
    await dialog.getByText(filmReleases[0].title, { exact: true }).waitFor()
    assert.equal(await keywordCandidates.count(), 0)
    assert.deepEqual(lookups.slice(beforeKeywords).map(url => [url.searchParams.get('source'), url.searchParams.get('page'), url.searchParams.getAll('keyword')]),
      [['garden', '1', customTerms], ['garden', '2', customTerms], ['garden', '1', []]])
    await page.keyboard.press('Escape')
    assert(await dialog.isVisible())
    await dialog.getByRole('button', { name: '关闭下载资源' }).click()
    await dialog.waitFor({ state: 'detached' })
    console.log('PASS browser keyword display, edit, explicit search, pagination and reset on mobile')

    await page.goto(fixture.browserOrigin + '/__agent-test/login/alice')
    const beforeTracks = lookups.length
    const tracked = downloadButton('银河之旅')
    const trackCard = page.locator('.trk-row').filter({ has: page.getByText('银河之旅', { exact: true }) })
    const more = trackCard.getByRole('button', { name: '更多操作' })
    const menu = page.getByRole('menu')
    const menuDownload = menu.getByRole('menuitem', { name: '下载', exact: true })
    const custom = page.locator('article').filter({ hasText: '手动记录' })
    for (const width of [360, 1180]) {
      await page.setViewportSize({ width, height: 840 })
      for (const view of ['卡片', '列表']) {
        await page.getByRole('group', { name: '追番查看方式' }).getByRole('button', { name: view, exact: true }).click()
        assert.equal(await custom.getByRole('button', { name: '回填 BGM' }).count(), 1)
        assert.equal(await custom.getByRole('button', { name: /下载/ }).count(), 0)
        let card: Locator
        if (view === '卡片') {
          card = trackCard
          assert.equal(await tracked.count(), 0)
          assert.equal(await card.getByRole('link', { name: 'BGM' }).getAttribute('href'), 'https://bgm.tv/subject/7101')
          await custom.getByRole('button', { name: '更多操作' }).click()
          await menu.waitFor()
          assert.equal(await menuDownload.count(), 0)
          await page.keyboard.press('Escape')
          await withinCard(more)
          await more.press('Enter')
          await menuDownload.waitFor()
          assert.equal(await menu.getByText(/Bangumi/).count(), 0)
          assert.equal(await menu.getByRole('menuitem', { name: '移出追番' }).count(), 1)
          const statuses = await menu.getByRole('menuitemradio').count()
          assert.equal(statuses, width === 360 ? 0 : 4)
          for (let i = 0; i < statuses; i++) await page.keyboard.press('ArrowDown')
          if (width === 360) assert.equal(lookups.length, beforeTracks)
          await openFrom(menuDownload, '银河之旅', bundle.title, 7101, true, { returnTo: more, keyboard: true })
          assert.equal(await more.getAttribute('aria-expanded'), 'false')
        } else {
          card = tracked.locator('xpath=ancestor::article')
          await withinCard(tracked)
          await openFrom(tracked, '银河之旅', bundle.title, 7101, true)
        }
        assert.match(await card.innerText(), /1\s*\/\s*3/)
        if (process.env.DOWNLOAD_SCREENSHOT_DIR) await card.screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, `entry-${view}-${width}.png`) })
      }
    }
    await page.getByRole('button', { name: '时间线', exact: true }).click()
    await page.getByRole('button', { name: '银河之旅', exact: true }).click()
    await openFrom(tracked, '银河之旅', bundle.title, 7101, true)
    await page.getByRole('dialog', { name: '编辑追番' }).getByRole('button', { name: '关闭' }).click()
    assert.equal(await page.getByRole('button', { name: '时间线', exact: true }).getAttribute('aria-pressed'), 'true')
    await page.getByRole('button', { name: '手动记录', exact: true }).click()
    const editTrack = page.getByRole('dialog', { name: '编辑追番' })
    await editTrack.getByRole('button', { name: '回填 BGM' }).click()
    const backfill = page.getByRole('dialog', { name: '回填 BGM' })
    await backfill.getByRole('button', { name: '关闭' }).click()
    await editTrack.getByRole('button', { name: '回填 BGM' }).click()
    await backfill.getByRole('textbox', { name: '搜索要贴进手帐的番剧' }).fill('星际旅人')
    await backfill.getByRole('button', { name: '回填', exact: true }).click()
    await openFrom(downloadButton('星际旅人'), '星际旅人', '[字幕组] Star Voyage - 01 [1080p]', 7102, true)
    await editTrack.getByRole('button', { name: '关闭' }).click()
    await page.setViewportSize({ width: 360, height: 740 })
    await page.goto(fixture.browserOrigin + '/#/anime')
    await title.click()
    await dialog.getByRole('button', { name: '下载资源' }).click()
    await dialog.getByRole('button', { name: '补充链接' }).click()
    const coverage = dialog.getByRole('group', { name: '收录范围' })
    await page.setViewportSize({ width: 320, height: 740 })
    for (const [name, description] of coverageHints) {
      await coverage.getByText(description, { exact: true }).waitFor()
      const choice = coverage.getByRole('button', { name, exact: true })
      assert.equal(await choice.evaluate(el => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent), description)
    }
    assert(await coverage.evaluate(el => el.scrollWidth <= el.clientWidth))
    if (process.env.DOWNLOAD_SCREENSHOT_DIR) await coverage.screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, 'download-coverage-editor-mobile.png') })
    await page.setViewportSize({ width: 360, height: 740 })
    await dialog.getByLabel('发布名称').fill('手工合集')
    await dialog.getByLabel('链接地址').fill('https://example.org/season.zip')
    const address = dialog.getByLabel('链接地址')
    await address.scrollIntoViewIfNeeded()
    const rect = await address.boundingBox()
    assert(rect)
    await page.mouse.move(rect.x + 10, rect.y + rect.height / 2)
    await page.mouse.down()
    await page.mouse.move(1, 1, { steps: 10 })
    await page.mouse.up()
    await page.mouse.click(1, 1)
    await page.keyboard.press('Escape')
    assert.equal(await address.inputValue(), 'https://example.org/season.zip')
    for (const name of ['返回简介', '关闭下载资源', '取消']) {
      await dialog.getByRole('button', { name, exact: true }).click()
      await page.getByText('有未保存的修改，要放弃吗？').waitFor()
      await page.getByRole('button', { name: '继续编辑' }).click()
      assert.equal(await address.inputValue(), 'https://example.org/season.zip')
    }
    await dialog.getByRole('button', { name: '整季合集' }).click()
    if (process.env.DOWNLOAD_SCREENSHOT_DIR) await dialog.screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, 'downloads-mobile.png') })
    await dialog.getByRole('button', { name: '保存链接' }).click()
    await dialog.getByText('手工合集', { exact: true }).waitFor()
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().width <= window.innerWidth))
    await dialog.getByRole('button', { name: '返回列表' }).click()
    await page.goto(fixture.browserOrigin + '/#/tracks')
    await page.getByRole('group', { name: '追番查看方式' }).getByRole('button', { name: '卡片', exact: true }).click()
    await more.click()
    await menuDownload.click()
    const manualRow = dialog.getByRole('listitem').filter({ hasText: '手工合集' })
    await manualRow.getByRole('button', { name: '编辑链接' }).click()
    await dialog.getByLabel('发布名称').fill('手工修订版')
    await dialog.getByRole('button', { name: '磁力', exact: true }).click()
    await dialog.getByLabel('链接地址').fill(magnet('0'.repeat(40)))
    await dialog.getByRole('button', { name: '保存链接' }).click()
    await dialog.getByText('手工修订版', { exact: true }).waitFor()
    const supplied = dialog.getByRole('region', { name: '管理员提供' })
    assert.equal(await supplied.getByRole('listitem').count(), 1)
    assert.equal(await season.getByRole('listitem').count(), 0)
    assert.match(await supplied.innerText(), /管理员补充 · 动漫花园 · 萌番组/)
    await dialog.getByRole('button', { name: '编辑链接' }).click()
    await dialog.getByRole('button', { name: '移除此链接' }).click()
    await dialog.getByRole('button', { name: '补充链接' }).waitFor()
    assert.equal(await dialog.getByText('手工修订版', { exact: true }).count(), 0)
    assert.equal(await season.getByRole('listitem').count(), 1)
    await dialog.getByRole('button', { name: '逐集设置下载' }).click()
    await dialog.locator('#download-episode-1').fill(fileUrl(1))
    await dialog.getByRole('button', { name: '返回', exact: true }).click()
    await page.getByRole('button', { name: '放弃修改' }).click()
    await dialog.waitFor({ state: 'detached' })
    await more.click()
    await menuDownload.click()
    await dialog.getByRole('button', { name: '逐集设置下载' }).click()
    assert.equal(await dialog.locator('#download-episode-1').inputValue(), '')
    await dialog.getByLabel('总集数').fill('250')
    await dialog.locator('#download-episode-1').fill(fileUrl(1))
    await dialog.locator('#download-episode-2').fill(fileUrl(2))
    assert.equal(await dialog.locator('#download-episode-3').inputValue(), fileUrl(3))
    await dialog.locator('#download-episode-3').clear()
    assert.equal(await dialog.locator('#download-episode-3').inputValue(), '')
    await dialog.getByRole('button', { name: '清除第 3 集的手填值' }).click()
    assert.equal(await dialog.locator('#download-episode-3').inputValue(), fileUrl(3))
    await dialog.getByLabel('跳到第几集').fill('250')
    await dialog.getByRole('button', { name: '前往' }).click()
    assert.equal(await dialog.locator('#download-episode-250').inputValue(), fileUrl(250))
    if (process.env.DOWNLOAD_SCREENSHOT_DIR) await dialog.screenshot({ path: join(process.env.DOWNLOAD_SCREENSHOT_DIR, 'download-episode-editor-mobile.png') })
    await dialog.getByLabel('总集数').fill('12')
    await dialog.getByRole('button', { name: '保存逐集直链' }).click()
    const zipLink = supplied.getByRole('link', { name: '下载整季 ZIP' })
    await zipLink.waitFor()
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
    const packed = page.waitForEvent('download')
    await zipLink.click()
    const packageDownload = await packed
    const entries = unzipSync(await readFile((await packageDownload.path())!))
    assert.equal(Object.keys(entries).length, 12)
    assert.deepEqual(Buffer.from(entries['第 12 集.mp4']), fileBytes(12))
    console.log('PASS mobile episode editor previews 250 episodes and hands 12 files to Chrome as one ZIP')
    const touch = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true })
    await touch.route('**/*', route => new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort())
    const phone = await touch.newPage()
    phone.on('pageerror', e => errors.push(e.message))
    await phone.goto(fixture.origin + '/#/')
    await phone.getByRole('button', { name: '知道啦' }).tap()
    const phoneEntry = phone.getByRole('button', { name: '下载《周历新番》的资源' })
    await phoneEntry.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest' }))
    await phoneEntry.tap()
    const phoneDialog = phone.getByRole('dialog')
    await phoneDialog.getByText('周历新番 - 01 [1080p]', { exact: true }).waitFor()
    await phoneDialog.getByRole('button', { name: '返回', exact: true }).tap()
    await phoneDialog.waitFor({ state: 'detached' })
    assert(await phoneEntry.evaluate(el => el === document.activeElement && el.getBoundingClientRect().height >= 44))
    await phone.goto(fixture.origin + '/#/anime')
    const phoneCatalog = phone.getByRole('button', { name: '下载《银河之旅》的资源' }).first()
    assert(await phoneCatalog.evaluate(el => el.clientHeight >= 44 && el.clientWidth >= 44))
    await phoneCatalog.tap()
    await phoneDialog.getByText(bundle.title, { exact: true }).waitFor()
    await phoneDialog.getByRole('button', { name: '返回', exact: true }).tap()
    await phone.goto(fixture.origin + '/__agent-test/login/alice')
    const phoneCard = phone.locator('.trk-row').filter({ has: phone.getByText('银河之旅', { exact: true }) })
    const phoneMore = phoneCard.getByRole('button', { name: '更多操作' })
    await phoneMore.tap()
    const phoneDownload = phone.getByRole('menuitem', { name: '下载', exact: true })
    const box = await phoneDownload.boundingBox()
    assert(box && box.height >= 44 && box.width >= 44)
    await phoneDownload.tap()
    await phoneDialog.getByText(bundle.title, { exact: true }).waitFor()
    await phoneDialog.getByRole('button', { name: '返回', exact: true }).tap()
    assert(await phoneMore.evaluate(el => el === document.activeElement))
    await touch.close()
    assert.deepEqual(errors, [])
    console.log('PASS Chromium catalog, current and archived calendars, all three tracks views, lazy lookup, restored focus, attachment bytes, clipboard, pagination and administrator edits')
  } finally { await browser.close(); await fixture.close() }
} else {
  const realNow = Date.now
  try {
    assert.equal((await fixture.originalFetch(fixture.origin + '/api/catalog/7101/details')).status, 200)
    assert.deepEqual(await (await get(7101)).json(), { ...empty, canEdit: false, episodes: 3 })
    assert.equal((await get(7104, '?source=garden')).status, 404)
    assert.equal((await get(999, '?source=ani')).status, 404)
    assert.equal((await get(7101, '?source=garden&page=0')).status, 400)
    assert.equal(calls.length, 0)
    const admin = await login('alice'), member = await login('bob')
    assert.equal((await get(7104, '?source=garden&season=2023-07')).status, 404)
    assert.equal((await get(7111, '?source=garden')).status, 404)
    assert.equal((await get(7111, '?source=garden&season=bad')).status, 400)
    assert.equal((await get(-7112, '?source=garden', { headers: { cookie: admin } })).status, 400)
    assert.equal((await get(104, '?source=garden', { headers: { cookie: admin } })).status, 404)
    assert.equal((await get(104, '?source=garden')).status, 404)
    assert.equal((await get(7113, '?source=garden')).status, 404)
    assert.equal(calls.length, 0)
    assert.equal((await list(7110, 'garden')).items[0].title, '周历新番 - 01 [1080p]')
    assert.equal((await list(7111, 'garden&season=2023-07')).items[0].title, '往期新番 - 01 [1080p]')
    const confirmed: DownloadResults = await (await get(7113, '?source=garden', { headers: { cookie: member } })).json()
    assert.equal(confirmed.items[0].title, 'Online Subject - 01 [1080p]')
    const start = calls.length
    const owned: DownloadResults = await (await get(104, '?source=garden', { headers: { cookie: member } })).json()
    assert.deepEqual(owned.items.map(r => r.title), ['公开原名 S02 - 01'])
    assert.deepEqual((await (await get(104, '?source=ani', { headers: { cookie: member } })).json()).items, [])
    assert.deepEqual(calls.slice(start).map(u => [u.searchParams.get('subject'), u.searchParams.has('include')]), [['104', false]])
    console.log('PASS local calendar, archived season and verified online additions before indexing, hidden works and account-only ID matching')
    assert.equal((await get(7104, '', { headers: { cookie: member } })).status, 404)
    const grant = await fixture.originalFetch(fixture.origin + '/api/auth/admins', {
      method: 'POST', headers: { cookie: admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedOwner: fixture.alice, changes: [{ id: fixture.bob, restrictedCatalog: true }] }),
    })
    assert.equal(grant.status, 200)
    assert.equal((await get(7104, '', { headers: { cookie: member } })).status, 200)
    const add = { ...empty, links: [link] }
    const historySave = await put(7111, add, admin, '?season=2023-07')
    assert.equal(historySave.status, 200)
    const historyLinks = await (await get(7111, '?season=2023-07')).json()
    assert.deepEqual(historyLinks.links, [link])
    assert.equal(historyLinks.canEdit, false)
    assert.equal((await put(7101, add)).status, 401)
    assert.equal((await put(7101, add, member)).status, 403)
    assert.equal((await put(7101, { ...add, links: [{ ...link, url: 'https://example.org/watch.m3u8' }] }, admin)).status, 400)
    assert.equal((await put(7101, { ...add, links: [{ ...link, url: 'javascript:void(0)' }] }, admin)).status, 400)
    assert.equal((await put(7101, { ...add, links: [{ ...link, kind: 'magnet', url: 'magnet:?xt=no' }] }, admin)).status, 400)
    const v2 = 'magnet:?xt=urn:btmh:1220' + 'a'.repeat(64)
    assert.equal((await put(7102, { ...add, links: [{ ...link, kind: 'magnet', url: v2 }] }, admin)).status, 200)
    const both = await Promise.all([put(7101, add, admin), put(7101, add, admin)])
    assert.deepEqual(both.map(r => r.status).sort(), [200, 409])
    const saved: ManualDownloads = await both.find(r => r.ok)!.json()
    seedIndex()
    assert.deepEqual(await (await get(7101)).json(), { ...saved, canEdit: false })
    const changed: ManualDownloads = await (await put(7101, { revision: saved.revision, links: [{ ...link, title: '第二版' }] }, admin)).json()
    assert.equal(changed.links[0].title, '第二版')
    console.log('PASS on-demand lookup, catalog visibility, admin add/edit, conflicting writes and index rebuild')

    const [garden, again, ani] = await Promise.all([list(7101, 'garden'), list(7101, 'garden'), list(7101, 'ani')])
    assert.deepEqual(garden, again)
    assert.deepEqual(garden.search, { mode: 'subject', suggestions: ['银河之旅', '银河旅行'] })
    assert.equal(garden.more, true)
    const season = garden.items.find(r => r.group === 'season')!
    assert.equal(season.id, '0'.repeat(40))
    assert.deepEqual(season.sources, ['dmhy', 'moe'])
    assert.equal(season.torrentUrl, undefined)
    assert.equal(garden.items.find(r => r.title.includes('[01-02'))?.group, 'other')
    assert.equal(garden.items.find(r => r.title.includes('漫画'))?.group, 'mixed')
    assert.equal(ani.items.length, 1)
    assert.deepEqual([ani.items[0].title, ani.items[0].kind, ani.items[0].first], [feedTitle, 'file', 2])
    const sequel = await list(7105, 'ani')
    assert.equal(sequel.items.length, 1)
    assert.match(sequel.items[0].title, /第二季/)
    assert.deepEqual((await list(7106, 'ani')).items, [])
    assert.equal(calls.filter(u => u.searchParams.get('subject') === '7101').length, 1)
    assert.equal((await list(7101, 'garden&page=2')).items[0].first, 1)
    const alias = await list(7102, 'garden')
    assert.deepEqual(alias.items.map(r => r.group), ['episode', 'mixed'])
    assert(alias.items.every(r => r.nameMatch))
    assert.deepEqual((await list(7103, 'garden')).items, [])
    console.log('PASS file-list verification, incomplete and mixed packs, hash dedup, pagination, aliases, season/year matching and ANi direct links')

    const beforeFilm = calls.length
    const movie = await list(film.id, 'garden')
    assert.deepEqual(movie.items.map(r => r.title), filmReleases.map(r => r.title))
    const [filmById, filmByName] = calls.slice(beforeFilm)
    assert.equal(calls.length - beforeFilm, 2)
    assert.equal(filmById.searchParams.get('subject'), String(film.id))
    assert.ok(['计时引爆摩天楼', '引爆摩天楼', '時計じかけの摩天楼'].every(name => filmByName.searchParams.getAll('include').includes(name)))
    assert.deepEqual(movie.search, { mode: 'names', keywords: filmByName.searchParams.getAll('include') })
    console.log('PASS movie subtitle fallback without extra requests; rejects other films, trailers, suffix lookalikes and another year')

    const beforeCustom = calls.length
    const keywordQuery = new URLSearchParams({ source: 'garden' })
    for (const word of [` ${customWord} `, customTerms[1], customWord]) keywordQuery.append('keyword', word)
    const customResponse = await get(film.id, '?' + keywordQuery, { headers: { cookie: member } })
    assert.equal(customResponse.status, 200)
    const custom = await customResponse.json() as DownloadResults
    assert.deepEqual(custom.search, { mode: 'keywords', keywords: customTerms })
    assert.equal(custom.more, true)
    assert.deepEqual(custom.items.map(r => [r.title, r.group, r.keywordOnly ?? false]), [
      [keywordCandidate.title, 'other', true], [keywordConfirmed.title, 'episode', false],
    ])
    assert.equal(calls.length - beforeCustom, 1)
    assert.equal(calls.at(-1)!.searchParams.has('subject'), false)
    assert.deepEqual(calls.at(-1)!.searchParams.getAll('include'), customTerms)
    const guestKeyword = await (await get(film.id, '?' + keywordQuery)).json() as DownloadResults
    assert.deepEqual(guestKeyword.items.map(r => r.title), [keywordConfirmed.title])
    assert.equal(guestKeyword.loginForKeywordCandidates, true)
    assert.equal(calls.length - beforeCustom, 1)
    keywordQuery.set('page', '2')
    const nextKeywords = await (await get(film.id, '?' + keywordQuery, { headers: { cookie: member } })).json() as DownloadResults
    assert.deepEqual(nextKeywords.items.map(r => r.title), [keywordNext.title])
    assert.equal(nextKeywords.more, false)
    assert.deepEqual(calls.at(-1)!.searchParams.getAll('include'), customTerms)
    const countBeforeInvalid = calls.length
    for (const query of ['?source=garden&keyword=%20', '?source=garden&keyword=' + 'a'.repeat(161), '?source=ani&keyword=film']) {
      assert.equal((await get(film.id, query)).status, 400)
    }
    assert.equal(calls.length, countBeforeInvalid)
    console.log('PASS keyword terms, paging, one search per query, validation and guest candidate visibility')

    Date.now = () => realNow() + 21 * 60_000
    detailFailure = true
    const partial = await list(7101, 'garden')
    assert.match(partial.warning!, /503/)
    assert.equal(partial.items.find(r => r.id === season.id)?.group, 'season')
    const count = calls.length
    assert.equal((await get(7104, '?source=ani')).status, 404)
    assert.equal((await list(7103, 'garden')).warning?.includes('503'), true)
    assert.equal(calls.length, count)
    Date.now = () => realNow() + 42 * 60_000
    failure = 429
    const limited = await list(7101, 'garden')
    assert.match(limited.warning!, /429/)
    assert.match(limited.warning!, /SOURCE_WINDOW.*合成来源暂停查询/)
    assert(limited.items.length > 0)
    const after = calls.length
    await list(7102, 'garden')
    const uncached = await list(7105, 'garden')
    assert.match(uncached.warning!, /429/)
    assert.deepEqual(uncached.items, [])
    assert.equal(calls.length, after)
    assert.deepEqual(await (await get(7101)).json(), { ...changed, canEdit: false })
    const removed = await put(7101, { revision: changed.revision, links: [] }, admin)
    assert.equal(removed.status, 200)
    const removedRecord = await removed.json() as ManualDownloads
    assert.deepEqual(removedRecord.links, [])
    assert.equal((await put(7101, add, admin)).status, 409)
    console.log('PASS 503 and 429 stop upstream requests across works, preserve cached releases and keep manual links editable')

    const fromMikan = await list(7101, 'mikan')
    assert.deepEqual(fromMikan.items.map(row => row.title), [mikanTitle])
    assert.deepEqual(fromMikan.items[0].shares, [
      { provider: '百度网盘', url: 'https://pan.baidu.com/s/CloudFixture?pwd=d123', code: 'd123' },
      { provider: '夸克网盘', url: 'https://pan.quark.cn/s/QuarkFixture' },
    ])
    assert.equal(calls.some(url => url.pathname === `/Home/Episode/${sequelHash}`), false)
    assert.equal(calls.some(url => url.hostname === 'pan.baidu.com' || url.hostname === 'pan.quark.cn'), false)

    const episodePlan = { total: 12, links: { 2: fileUrl(2), 3: fileUrl(3) }, infer: true }
    assert.equal(episodeDownloadResolver(episodePlan)(1)?.url, fileUrl(1))
    assert.equal(episodeDownloadResolver({ ...episodePlan, links: { 1: fileUrl(1) } })(2), null)
    assert.equal(episodeDownloadResolver({ ...episodePlan, infer: false })(1), null)
    assert.equal(episodeDownloadResolver({ ...episodePlan, links: { 1: `${fileUrl(1)}?signature=one`, 2: `${fileUrl(2)}?signature=two` } })(3), null)
    assert.equal(episodeDownloadResolver({ ...episodePlan, links: { ...episodePlan.links, 4: '' } })(4), null)
    assert.equal(completeEpisodeFiles({ ...empty, episodePlan: { ...episodePlan, links: { ...episodePlan.links, 4: fileUrl(1) } } }, 3), null)
    assert.equal((await put(7101, { ...empty, episodePlan }, member)).status, 403)
    const planSave = await put(7101, { revision: removedRecord.revision, links: [], episodePlan }, admin)
    assert.equal(planSave.status, 200, await planSave.clone().text())
    const planRecord = await planSave.json() as ManualDownloads
    assert.deepEqual(planRecord.episodePlan, episodePlan)

    const startPackage = () => get(7101, '', { method: 'POST' })
    const prepared = await startPackage()
    assert.equal(prepared.status, 200)
    const archive = await prepared.json() as { url: string }
    const takeArchive = (options?: RequestInit) => fixture.originalFetch(fixture.origin + archive.url, options)
    const upstreamBefore = calls.filter(url => url.hostname === 'media.example.org').length
    const head = await takeArchive({ method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.match(head.headers.get('content-disposition')!, /^attachment;/)
    assert.equal(calls.filter(url => url.hostname === 'media.example.org').length, upstreamBefore)
    assert.equal((await fixture.originalFetch(fixture.origin + archive.url.replace('/7101/', '/7102/'))).status, 401)
    const zip = await takeArchive()
    assert.equal(zip.status, 200)
    assert.equal(zip.headers.get('x-accel-buffering'), 'no')
    const files = unzipSync(new Uint8Array(await zip.arrayBuffer()))
    assert.equal(Object.keys(files).length, 12)
    for (let episode = 1; episode <= 12; episode++) assert.deepEqual(Buffer.from(files[`第 ${String(episode).padStart(2, '0')} 集.mp4`]), fileBytes(episode))
    assert.equal(calls.filter(url => url.hostname === 'media.example.org').length, upstreamBefore + 12)

    redirectArchive = true
    assert.equal((await takeArchive()).status, 502)
    assert.equal(calls.some(url => url.hostname === '127.0.0.1'), false)
    redirectArchive = false
    archiveFailureAt = 1
    const failedArchive = await takeArchive()
    assert.equal(failedArchive.status, 502)
    assert.match((await failedArchive.json() as { error: string }).error, /第 1 集.*503/)
    archiveFailureAt = 2
    const midstreamBefore = calls.filter(url => url.hostname === 'media.example.org').length
    const incomplete = await takeArchive()
    assert.equal(incomplete.status, 200)
    await assert.rejects(incomplete.arrayBuffer())
    assert.equal(calls.filter(url => url.hostname === 'media.example.org').length, midstreamBefore + 2)
    archiveFailureAt = 0
    const editedAgain = await put(7101, { revision: planRecord.revision, links: [] }, admin)
    assert.deepEqual((await editedAgain.json() as ManualDownloads).episodePlan, episodePlan)
    assert.equal((await takeArchive()).status, 409)
    console.log('PASS Mikan share descriptions, plan inference and manual priority, twelve-file anonymous-ticket archive, HEAD without fetching, redirect and stale-ticket guards')
  } finally { Date.now = realNow; await fixture.close() }
}
