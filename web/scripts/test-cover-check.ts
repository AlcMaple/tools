import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { createAgentUiFixture } from './agent-ui-fixture'
import type { CoverDetail, CoverPage, CoverStatus } from '../shared/cover-check'

if (process.argv[2] === '--resume') {
  assert(process.env.DATA_DIR?.includes('maple-agent-ui-'))
  const { status, list } = await import('../server/cover-check')
  assert.equal(status().report?.global.healthy, 303)
  assert.equal(list({ state: 'all', who: 'alice', search: '-3701' }).rows.length, 1)
  const { db } = await import('../server/db')
  assert(db.prepare('SELECT count(*) FROM cover_events').pluck().get())
  db.close()
  process.exit(0)
}
process.env.NODE_ENV = 'test'
process.env.AGENT_UI_FIXTURE = '1'
const f = await createAgentUiFixture()
const { db, alice, bob, origin, originalFetch } = f
process.env.FEEDBACK_ADMIN_USER_IDS = String(alice)
const root = process.env.DATA_DIR!
const path = '/api/auth/admins/covers'
const login = async (name: string) =>
  (await originalFetch(origin + '/__agent-test/login/' + name, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]
const owner = await login('alice'),
  member = await login('bob')
async function request(url: string, method = 'GET', body?: unknown, cookie = owner, status = 200) {
  const form = Buffer.isBuffer(body)
  const res = await originalFetch(origin + url, {
    method,
    headers: {
      cookie,
      origin,
      ...(form
        ? { 'Content-Type': 'multipart/form-data; boundary=fixture', Connection: 'close' }
        : body
          ? { 'Content-Type': 'application/json' }
          : {}),
    },
    body: form ? body : body ? JSON.stringify(body) : undefined,
  })
  if (res.status !== status) assert.fail(url + ' ' + res.status + ' ' + (await res.text()).slice(0, 300))
  if (url.startsWith(path)) assert.match(res.headers.get('cache-control')!, /no-store/)
  return res
}
const read = async <T>(url: string, method = 'GET'): Promise<T> => (await (await request(url, method)).json()) as T
const list = (q = '') => read<CoverPage>(path + '?view=list&' + q)
async function check(fail = false, full = false) {
  let result = await read<CoverStatus>(path + (full ? '?full=1' : ''), 'POST')
  for (let i = 0; i < (process.env.COVER_SCALE ? 6000 : 300) && result.progress; i++) {
    await delay(25)
    result = await read<CoverStatus>(path)
  }
  assert(!result.progress)
  assert.equal(!!result.error, fail, result.error)
  return result.report!
}
const picture = (background: string) =>
  sharp({ create: { width: 80, height: 120, channels: 3, background } })
    .png()
    .toBuffer()
const a = await picture('#338f86'),
  b = await picture('#df9a5c')
const upload = async (url: string, bytes: Buffer, cookie = owner) => {
  const form = Buffer.concat([
    Buffer.from(
      '--fixture\r\nContent-Disposition: form-data; name="file"; filename="test.png"\r\nContent-Type: image/png\r\n\r\n',
    ),
    bytes,
    Buffer.from('\r\n--fixture--\r\n'),
  ])
  await request(url + '/cover', 'POST', form, cookie)
}
const personal = '/api/tracks/-3701',
  catalog = '/api/catalog/301'
const file = join(root, 'covers', alice + '_-3701')
const image = path + '?view=image&original=1&uid=' + alice + '&bid=-3701'
const detail = path + '?view=detail&uid=' + alice + '&bid=-3701'
try {
  const idx = new Database(join(root, 'bgm_index.db'))
  idx.exec(`CREATE TABLE anime (bgm_id INTEGER PRIMARY KEY, name TEXT, name_cn TEXT, aliases TEXT, date TEXT, score REAL, tags TEXT, nsfw INTEGER, eps INTEGER, votes INTEGER);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO anime VALUES (301,'Paper Moon','纸月','[]','2026-10-01',8,'[]',0,12,100)`)
  idx.close()
  await request(path, 'GET', undefined, member, 403)
  await request(path, 'POST', undefined, member, 403)
  writeFileSync(join(root, 'bgm-cover-cache', 'fixture.png'), a)
  const { nextCheckDelay } = await import('../server/cover-check')
  assert.equal(nextCheckDelay(Date.parse('2026-12-28T03:59:59+08:00')), 1000)
  assert.equal(nextCheckDelay(Date.parse('2026-12-28T04:00:00+08:00')), 86400000)
  const zero = await check()
  assert.equal(zero.personal.total + zero.global.total, 0)
  assert.equal(zero.global.added, 0)
  await upload(catalog, a)
  assert.equal((await check()).global.total, 1)
  await upload(catalog, b)
  assert.equal((await check()).global.replaced, 1)
  await request(catalog + '/cover', 'DELETE')
  assert.equal((await read<CoverStatus>(path)).live?.catalog, 0)
  assert.equal((await check()).global.removed, 1)
  const { Agent, MockAgent } = await import('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  mock.get('https://8.8.8.8').intercept({ path: '/fixture.png' }).reply(200, a)
  const dispatch = Agent.prototype.dispatch
  try {
    Agent.prototype.dispatch = function (opts, handler) {
      return String(opts.origin) === 'https://8.8.8.8'
        ? mock.get('https://8.8.8.8').dispatch(opts, handler)
        : dispatch.call(this, opts, handler)
    }
    await request(catalog + '/cover', 'PUT', { url: 'https://8.8.8.8/fixture.png' })
  } finally {
    Agent.prototype.dispatch = dispatch
    await mock.close()
  }
  assert.equal((await read<CoverDetail>(path + '?view=detail&uid=0&bid=301')).events[0].action, '链接导入')
  for (const cookie of [owner, member]) {
    await request(personal, 'PUT', { title: '夏日手帐', episode: 1, status: 'watching' }, cookie)
    await upload(personal, a, cookie)
  }
  const live = (await read<CoverStatus>(path)).live!
  assert.deepEqual([live.catalog, live.personal, live.shared, live.users], [1, 2, 0, 2])
  assert.equal((await list('kind=personal')).rows.length, 2)
  assert.equal((await list('kind=users')).users[0].n, 1)
  assert.equal((await list('kind=catalog')).rows.length, 1)
  const good = await check()
  const cached = await check()
  assert.deepEqual([cached.checked, cached.reused], [0, 3])
  assert.deepEqual([good.personal.healthy, good.users, good.global.healthy], [2, 2, 1])
  assert.equal((await list('who=alice&search=' + encodeURIComponent('夏日'))).rows.length, 1)
  assert.equal((await list('kind=users')).users.length, 2)
  await request(image, 'GET', undefined, member, 403)
  await request(detail, 'GET', undefined, member, 403)
  process.env.FEEDBACK_ADMIN_USER_IDS = alice + ',' + bob
  assert.deepEqual(Buffer.from(await (await request(image, 'GET', undefined, member)).arrayBuffer()), a)
  process.env.FEEDBACK_ADMIN_USER_IDS = String(alice)
  await request(image, 'GET', undefined, member, 403)
  assert.equal(db.prepare("SELECT count(*) FROM admin_audit WHERE action='cover.inspect'").pluck().get(), 1)
  console.log('PASS zero, catalog upload/replace/reset, negative IDs, distinct users, search, audit, revocation')
  await upload(personal, b)
  assert.equal((await check()).personal.bad, 0)
  writeFileSync(file, a)
  for (let i = 0; i < 2; i++) {
    assert.equal((await check()).personal.bad, 1)
    assert.match((await list('state=bad')).rows[0].issues.join(), /内容变化/)
  }
  for (const [bytes, issue] of [
    [Buffer.alloc(0), '空文件'],
    [a.subarray(0, 50), '损坏'],
  ] as const) {
    writeFileSync(file, bytes)
    assert.equal((await check()).personal.bad, 1)
    assert((await list('state=bad')).rows[0].issues.join().includes(issue))
  }
  unlinkSync(file)
  const lost = await check()
  assert.deepEqual([lost.personal.total, lost.personal.missing], [2, 1])
  writeFileSync(file, b)
  const orphan = join(root, 'covers', alice + '_101')
  writeFileSync(orphan, a)
  db.prepare("UPDATE tracks SET cover_mime='image/jpeg' WHERE user_id=? AND bgm_id=-3701").run(alice)
  assert.equal((await check()).personal.bad, 2)
  assert.deepEqual(readFileSync(orphan), a)
  const dir = join(root, 'covers')
  renameSync(dir, dir + '-offline')
  assert.equal((await check(true)).personal.bad, 2)
  renameSync(dir + '-offline', dir)
  db.prepare("UPDATE tracks SET cover_mime='image/png' WHERE user_id=? AND bgm_id=-3701").run(alice)
  unlinkSync(orphan)
  const valid = await check()
  assert.equal(valid.personal.bad, 0)
  const { coverChange } = await import('../server/cover-journal')
  assert.throws(
    db.transaction(() => {
      coverChange(alice, -3701, alice, '回滚测试', '', a)
      throw Error('rollback')
    }),
    /rollback/,
  )
  assert.equal((await read<CoverDetail>(detail)).events.length, 2)
  console.log('PASS decode, missing, orphan, MIME, silent replacement, persistent warning, failed scan, rollback')
  if (process.env.COVER_SHOTS) {
    const { default: puppeteer } = await import('puppeteer-core')
    const browser = await puppeteer.launch({
      executablePath: process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headless: true,
    })
    try {
      const page = await browser.newPage()
      page.on('pageerror', (e) => console.error(e))
      await page.setRequestInterception(true)
      page.on('request', (r) => void (r.url().startsWith(origin) || r.url().startsWith('data:') ? r.continue() : r.abort()))
      await page.goto(origin + '/__agent-test/login/alice')
      await page.goto(origin + '/#/settings')
      await page.waitForSelector('[data-mod=admins] .pocket-tab', { timeout: 5000 })
      await delay(1700)
      await page.click('[data-mod=admins] .pocket-tab')
      await page.click('::-p-text(封面管理)')
      await page.waitForSelector('.cm-ok', { timeout: 5000 })
      for (const width of [1280, 390]) {
        await page.setViewport({ width, height: 960 })
        for (const value of ['light', 'dark']) {
          await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value }])
          await delay(350)
          const el = (await page.$('.admin-settings'))!
          await el.screenshot({ path: join(process.env.COVER_SHOTS, width + '-' + value + '.png') as `${string}.png` })
          assert(await el.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
        }
        await page.click('.cm .btn-ghost')
        await page.waitForSelector('.cm-card')
        await page.type('.cm input', 'alice')
        await delay(450)
        await page.click('.cm-card')
        await page.waitForSelector('.cm a')
        await delay(300)
        const card = (await page.$('.cm article'))!
        await card.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        await delay(350)
        await card.screenshot({ path: join(process.env.COVER_SHOTS, width + '-detail.png') as `${string}.png` })
        await page.click('.cm .btn-ghost')
      }
      writeFileSync(file, a)
      await page.click('.cm-refresh')
      await page.waitForSelector('.cm .cm-alert', { timeout: 6000 })
      await page.click('.cm .cm-link.cm-alert')
      await page.waitForSelector('.cm-card .cm-alert')
      const warning = (await page.$('.cm'))!
      await warning.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await delay(350)
      await warning.screenshot({ path: join(process.env.COVER_SHOTS, 'alert.png') as `${string}.png` })
      writeFileSync(file, b)
      assert.equal((await check()).personal.bad, 0)
    } finally {
      await browser.close()
    }
  }
  await request(personal, 'PUT', { cover: '' })
  await delay(50)
  assert.equal((await check()).personal.removed, 1)
  assert.notEqual((await read<CoverDetail>(detail)).source, '个人封面')
  await request(personal, 'DELETE')
  await check()
  const deleted = await read<CoverDetail>(detail)
  assert(!deleted.tracked)
  assert.equal(deleted.events[0].action, '删除追番')
  assert.equal((await list('who=alice&search=-3701&state=all')).rows.length, 1)
  const fields = { title: '公开测试', summary: '公开资料', expectedOwner: bob }
  const published = (await (await request(personal + '/publish', 'POST', fields, member, 201)).json()) as { bgmId: number }
  const route = '/api/catalog/' + published.bgmId + '/shared'
  const info = (await (await request(route, 'GET', undefined, member)).json()) as { revision: string }
  const form = Buffer.concat([
    Buffer.from(
      '--fixture\r\nContent-Disposition: form-data; name="data"\r\n\r\n' +
        JSON.stringify({ ...fields, revision: info.revision }) +
        '\r\n--fixture\r\nContent-Disposition: form-data; name="cover"; filename="test.png"\r\nContent-Type: image/png\r\n\r\n',
    ),
    a,
    Buffer.from('\r\n--fixture--\r\n'),
  ])
  await request(route, 'PUT', form, member)
  const moved = (await read<CoverStatus>(path)).live!
  assert.deepEqual([moved.shared, moved.catalog, moved.personal, moved.users], [1, 1, 1, 1])
  assert.equal((await list('kind=shared')).rows.length, 1)
  const migrated = await check()
  assert.deepEqual([migrated.global.healthy, migrated.personal.healthy, migrated.personal.bad], [2, 1, 0])
  const sync = '/api/tracks/sync'
  const before = await read<{ rev: number; data: { bgmId: number }[] }>(sync)
  await upload('/api/tracks/101', a)
  await upload('/api/tracks/102', b)
  assert.equal((await list('kind=users&who=' + alice)).users[0].n, 2)
  const rev = (await read<{ rev: number }>(sync)).rev
  await request(sync, 'POST', {
    baseRev: rev,
    data: before.data.map((r) => ({ bgmId: r.bgmId, episode: 4, status: 'watching' })),
  })
  assert.equal((await check()).personal.healthy, 3)
  await request(sync, 'PATCH', {
    accountId: alice,
    baseRev: (await read<{ rev: number }>(sync)).rev,
    data: [],
    deletedIds: [101, 102],
  })
  assert.equal((await read<CoverStatus>(path)).live!.personal, 1)
  await delay(40)
  assert.equal((await check()).personal.removed, 2)
  console.log('PASS isolated link import, shared BLOB, ID change, full sync and explicit batch deletion')
  const remove = join(root, 'catalog-covers', '301')
  unlinkSync(remove)
  db.prepare('DELETE FROM catalog_override WHERE bgm_id=301').run()
  db.prepare("INSERT INTO catalog_override(bgm_id,cover_mime,updated_at) VALUES(302,'image/png',1)").run()
  writeFileSync(join(root, 'catalog-covers', '302'), a)
  const swap = await check()
  assert.deepEqual([swap.global.total, swap.global.added, swap.global.lost], [2, 1, 1])
  assert.equal((await check()).global.lost, 1)
  db.prepare("INSERT INTO catalog_override(bgm_id,cover_url,updated_at) VALUES(303,'https://example.invalid/test.png',1)").run()
  for (let id = 400; id < 700; id++) {
    db.prepare("INSERT INTO catalog_override(bgm_id,cover_mime,updated_at) VALUES(?,'image/png',1)").run(id)
    writeFileSync(join(root, 'catalog-covers', String(id)), a)
  }
  const baseline = (await read<CoverStatus>(path)).report!.at
  await request(path, 'POST')
  await upload(catalog, b)
  await delay(120)
  const interrupted = await read<CoverStatus>(path)
  assert(interrupted.error)
  assert.equal(interrupted.report?.at, baseline)
  const start = Date.now()
  const loaded = await check()
  assert.deepEqual([loaded.global.healthy, loaded.global.bad, loaded.legacy], [303, 0, 1])
  assert.equal((await list('kind=site&page=1')).rows.length, 20)
  console.log(
    'PASS equal totals with disappearance, concurrent write guard, legacy URL, pagination, 303 global covers in',
    Date.now() - start,
    'ms',
  )
  const fast = await check()
  assert.deepEqual([fast.checked, fast.reused], [0, 304])
  writeFileSync(join(root, 'catalog-covers', '402'), b)
  const one = await check()
  assert.deepEqual([one.checked, one.reused, one.global.bad], [1, 303, 1])
  writeFileSync(join(root, 'catalog-covers', '402'), a)
  assert.equal((await check()).global.bad, 0)
  console.log('PASS incremental counts, unchanged 0/304 reads, external replacement 1/304 reads')
  assert.equal((await check(false, true)).checked, 304)
  assert.equal((await check()).checked, 0)
  const prior = (await read<CoverStatus>(path)).live
  assert.throws(
    db.transaction(() => {
      db.prepare('DELETE FROM catalog_override WHERE bgm_id=302').run()
      throw Error('abort live count')
    }),
    /abort live count/,
  )
  assert.deepEqual((await read<CoverStatus>(path)).live, prior)
  console.log('PASS force verification, 04:00 Beijing timer, live counter rollback')
  const runner = fileURLToPath(import.meta.resolve('tsx/cli'))
  const restart = spawnSync(process.execPath, [runner, fileURLToPath(import.meta.url), '--resume'], {
    encoding: 'utf8',
    timeout: 20000,
  })
  assert.equal(restart.status, 0, restart.stderr)
  await db.backup(join(root, 'snapshot.db'))
  const backup = new Database(join(root, 'snapshot.db'), { readonly: true })
  for (const table of ['cover_check', 'cover_events', 'cover_inventory', 'cover_live', 'cover_totals'])
    assert(
      backup
        .prepare('SELECT count(*) FROM ' + table)
        .pluck()
        .get(),
    )
  backup.close()
  if (process.env.COVER_SCALE === '1') {
    const insert = db.prepare("INSERT INTO catalog_override(bgm_id,cover_mime,updated_at) VALUES(?,'image/png',1)")
    db.transaction(() => {
      for (let i = 10000; i < 19696; i++) {
        insert.run(i)
        writeFileSync(join(root, 'catalog-covers', String(i)), a)
      }
    })()
    const t0 = performance.now()
    const live = (await read<CoverStatus>(path)).live!
    assert.equal(live.catalog + live.personal + live.shared, 10000)
    const t1 = performance.now()
    const first = await check()
    assert.equal(first.checked, 9696)
    const t2 = performance.now()
    const next = await check()
    assert.deepEqual([next.checked, next.reused], [0, 10000])
    const t3 = performance.now()
    writeFileSync(join(root, 'catalog-covers', '15000'), b)
    const replaced = await check()
    assert.deepEqual([replaced.checked, replaced.reused, replaced.global.bad], [1, 9999, 1])
    console.log('PASS 10000 entries (ms)', {
      overview: t1 - t0,
      initial: t2 - t1,
      unchanged: t3 - t2,
      oneChanged: performance.now() - t3,
    })
  }
  console.log('PASS reset, delete, historical search and database snapshot')
} finally {
  await f.close()
}
