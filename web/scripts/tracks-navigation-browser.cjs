const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow } = require('electron')

const origin = process.env.AGENT_UI_BROWSER_ORIGIN
const cdnCover = process.argv[4]
const coverBytes = readFileSync(process.argv[3])
assert(origin && new URL(origin).hostname === 'agent-phase4.localhost')
app.setPath('userData', process.argv[2])
app.commandLine.appendSwitch('disable-gpu')

async function main() {
  await app.whenReady()
  const window = new BrowserWindow({ show: false, width: 1360, height: 980, webPreferences: { contextIsolation: true, nodeIntegration: false } })
  const cdnRequests = []
  const coverUploads = []
  const trackWrites = []
  const session = window.webContents.session
  session.webRequest.onCompleted({ urls: ['http://*/*'] }, details => {
    if (details.method === 'POST' && details.url.startsWith(origin + '/api/tracks/') && details.url.endsWith('/cover')) {
      coverUploads.push(details.statusCode)
    }
  })
  session.protocol.handle('https', request => {
    if (request.url !== cdnCover) return new Response(null, { status: 404 })
    const referer = request.headers.get('referer') ?? (request.referrer === 'about:client' ? '' : request.referrer)
    const responseCode = referer ? 403 : 200
    cdnRequests.push({ referer, responseCode })
    return new Response(referer ? '403 Forbidden' : coverBytes, {
      status: responseCode,
      headers: { 'Content-Type': referer ? 'text/plain' : 'image/webp', 'Cache-Control': 'no-store' },
    })
  })
  session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, done) => {
    if (request.url === origin + '/api/tracks/101' && request.method !== 'GET') trackWrites.push(request.method)
    done({ cancel: new URL(request.url).origin !== origin && request.url !== cdnCover })
  })
  const read = expression => window.webContents.executeJavaScript(expression)
  const waitFor = async expression => {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (await read(expression)) return
      await delay(25)
    }
    throw new Error('TRACKS_NAVIGATION_DOM_TIMEOUT: ' + expression)
  }
  const click = expression => read(`(() => { const target = ${expression}; if (!target) throw new Error('TRACKS_NAVIGATION_TARGET_MISSING'); target.click() })()`)
  const selected = () => read("document.querySelector('.tabf.on')?.textContent.trim() ?? ''")
  const cards = () => read("document.querySelectorAll('main article').length")
  const query = () => read("document.querySelector('#trkSearch')?.value ?? ''")
  const fillQuery = value => read(`(() => { const input = document.querySelector('#trkSearch'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await window.loadURL(origin + '/__agent-test/login/alice')
  await waitFor("document.querySelectorAll('main article').length === 3")
  const cdnCardImg = `document.querySelector(${JSON.stringify(`main img[src="${cdnCover}"]`)})`
  const diskCover = 'document.querySelector(\'main img[src^="/api/tracks/102/cover-file"]\')'
  const imageReady = async selector => {
    await read(`${selector}?.scrollIntoView({block: 'center'})`)
    await waitFor(`${selector}?.complete`)
    return read(`({ width: ${selector}.naturalWidth, policy: ${selector}.getAttribute('referrerpolicy') })`)
  }
  const trackImage = await imageReady(cdnCardImg)
  console.log('CDN_TRACK_REQUEST ' + JSON.stringify(cdnRequests))
  assert.deepEqual(cdnRequests, [{ referer: '', responseCode: 200 }], 'TRACK_CDN_WITH_SITE_REFERER_RETURNS_403')
  assert(trackImage.width > 0, 'CDN_WEBP_MUST_DECODE_ON_TRACK_CARD')
  assert.equal(trackImage.policy, 'no-referrer')
  await click(`${cdnCardImg}.closest('.trk-cover')`)
  const editImage = await imageReady("document.querySelector('[aria-label=\"编辑追番\"] img.dlg-cover')")
  assert(editImage.width > 0, 'CDN_WEBP_MUST_DECODE_IN_EDITOR')
  assert.equal(editImage.policy, 'no-referrer')
  await click("document.querySelector('[aria-label=\"编辑追番\"] .dlg-close')")
  const upload = await imageReady(diskCover)
  assert(upload.width > 0, 'SAME_ORIGIN_UPLOADED_WEBP_MUST_STILL_DECODE')
  assert.equal(upload.policy, null)
  const firstCoverSrc = await read(diskCover + ".getAttribute('src')")
  await click(diskCover + ".closest('.trk-cover')")
  const uploadFile = async (base64, filename, type) => {
    const expectedUploads = coverUploads.length + 1
    await click("document.querySelector('[aria-label=\"编辑追番\"] .dlg-cover-btn')")
    await read("(() => { const input = document.querySelector('[aria-label=\"编辑追番\"] input[type=\"file\"]'); const bytes = Uint8Array.from(atob(" + JSON.stringify(base64) + "), char => char.charCodeAt(0)); const transfer = new DataTransfer(); transfer.items.add(new File([bytes], " + JSON.stringify(filename) + ", { type: " + JSON.stringify(type) + " })); input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()")
    await waitFor("Array.from(document.querySelectorAll('[role=\"alertdialog\"] button')).some(button => button.textContent.trim() === '更换封面')")
    await click("Array.from(document.querySelectorAll('[role=\"alertdialog\"] button')).find(button => button.textContent.trim() === '更换封面')")
    const deadline = Date.now() + 10_000
    while (coverUploads.length < expectedUploads && Date.now() < deadline) await delay(25)
    assert.equal(coverUploads[expectedUploads - 1], 200, 'fixture upload must complete successfully')
  }
  await uploadFile('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'replacement.png', 'image/png')
  const storedWidth = await read("fetch('/api/tracks/102/cover-file?fixture-proof=1', { cache: 'no-store' }).then(response => response.blob()).then(createImageBitmap).then(image => image.width)")
  assert.equal(storedWidth, 1, 'successful upload must store the replacement before checking the visible image')
  await waitFor(diskCover + "?.naturalWidth === 1 && document.querySelector('[aria-label=\"编辑追番\"] img.dlg-cover')?.naturalWidth === 1")
  const secondCoverSrc = await read(diskCover + ".getAttribute('src')")
  assert.notEqual(secondCoverSrc, firstCoverSrc, 'replacement must change the displayed private cover address')
  await uploadFile(coverBytes.toString('base64'), 'original.webp', 'image/webp')
  await waitFor(diskCover + "?.naturalWidth === 190 && document.querySelector('[aria-label=\"编辑追番\"] img.dlg-cover')?.naturalWidth === 190")
  const aliceCoverSrc = await read(diskCover + ".getAttribute('src')")
  assert.notEqual(aliceCoverSrc, secondCoverSrc, 'same-millisecond replacement must change the displayed address')
  await click("document.querySelector('[aria-label=\"编辑追番\"] button[aria-label=\"减一集\"]')")
  await waitFor("document.querySelector('[aria-label=\"编辑追番\"] button[aria-label=\"减一集\"]')?.nextElementSibling?.textContent.trim() === 'EP 11'")
  assert.equal(await read(diskCover + ".getAttribute('src')"), aliceCoverSrc, 'progress updates must not reload the cover')
  await click("document.querySelector('[aria-label=\"编辑追番\"] button[aria-label=\"加一集\"]')")
  await waitFor("document.querySelector('[aria-label=\"编辑追番\"] button[aria-label=\"减一集\"]')?.nextElementSibling?.textContent.trim() === 'EP 12'")
  assert.equal(await read(diskCover + ".getAttribute('src')"), aliceCoverSrc, 'progress updates must not reload the cover')
  await click("document.querySelector('[aria-label=\"编辑追番\"] .dlg-close')")
  await window.reload()
  await waitFor(diskCover + '?.naturalWidth === 190')
  const cacheControl = await read("fetch('/api/tracks/102/cover-file', { cache: 'no-store' }).then(response => response.headers.get('cache-control'))")
  assert.match(cacheControl, /no-store/i, 'private covers must not survive account changes in browser cache')
  console.log('PASS tracks cover: two same-millisecond replacements update editor, card and ordinary reload')
  await read('window.scrollTo(0, 0)')
  console.log('PASS tracks cover: CDN WebP decodes in card and editor; uploaded WebP unchanged')

  const choose = label => click(`Array.from(document.querySelectorAll('.anime-order button,.order-direction button,.view-mode button')).find(b => b.textContent.trim() === ${JSON.stringify(label)})`)
  const opened = []
  window.webContents.setWindowOpenHandler(({ url }) => {
    opened.push(new URL(url))
    return { action: 'deny' }
  })
  const openWatch = async title => {
    await click(`Array.from(document.querySelectorAll('main article')).find(row => row.textContent.includes(${JSON.stringify(title)})).querySelector('button[title^="挑个源看"]')`)
    await waitFor("!!document.querySelector('.dlg-wsrc')")
  }
  const closeWatch = () => click("document.querySelector('.dlg-wsrc .dlg-close')")
  const choices = () => read("Array.from(document.querySelectorAll('.dlg-wsrc [aria-pressed]'), b => [b.textContent.trim(), b.ariaPressed])")
  const pickNext = () => click("Array.from(document.querySelectorAll('.dlg-wsrc button')).find(b => b.textContent.trim() === '第 8 话')")
  for (const [width, view] of [[1360, '卡片'], [390, '列表']]) {
    window.setContentSize(width, 980)
    await waitFor(`innerWidth === ${width}`)
    await choose(view)
    await openWatch('葬送的芙莉莲')
    await waitFor("document.querySelector('.wsrc-bound')?.textContent.includes('本地合集')")
    assert.deepEqual(await choices(), [['第 7 话', 'true'], ['第 8 话', 'false']], 'must default to the journal episode and offer the next episode')
    await pickNext()
    assert.deepEqual(await choices(), [['第 7 话', 'false'], ['第 8 话', 'true']])
    assert.match(await read("document.querySelector('.wsrc-bound').textContent"), /第 20 集/)
    assert(await read("document.querySelector('.dlg-wsrc').scrollWidth <= document.querySelector('.dlg-wsrc').clientWidth"))
    await closeWatch()
    assert.equal(opened.length, 0, 'choosing and cancelling must not start playback')
    await openWatch('葬送的芙莉莲')
    assert.equal(await read("document.querySelector('.dlg-wsrc [aria-pressed=true]').textContent"), '第 7 话')
    await pickNext()
    await click("document.querySelector('.wsrc-episodes button:first-child')")
    await click("document.querySelector('.wsrc-grp .wsrc-btns button:first-child')")
    assert.equal(opened.shift()?.searchParams.get('ep'), '19', 'switching back must open the saved episode')
    for (const [button, path] of [['first', '/api/player/page'], ['last', '/api/xifan/source-page']]) {
      await openWatch('葬送的芙莉莲')
      await pickNext()
      await click(`document.querySelector('.wsrc-grp .wsrc-btns button:${button}-child')`)
      const url = opened.shift()
      assert.equal(url?.pathname, path)
      assert.equal(url.searchParams.get('ep'), '20', 'apply the 12-episode collection offset once')
      if (button === 'first') assert.equal(url.searchParams.get('bgmId'), '101')
    }
    assert.deepEqual(trackWrites, [], 'opening a source must not edit the journal')
    for (const title of ['夏目友人帐', '摇曳露营△']) {
      await openWatch(title)
      assert.deepEqual(await choices(), [], 'no next episode on an unstarted or completed track')
      await closeWatch()
    }
    console.log(`PASS tracks watch: ${view} ${width}px, cancel/reopen 7, next 8 → collection 20 on both links`)
  }
  await choose('卡片')
  window.setContentSize(1360, 980)
  await waitFor("innerWidth === 1360 && !!document.querySelector('.trk-title')")

  // 模拟选源期间手帐更新；旧的「下一话」不能跟着进度再往前跳一集
  await openWatch('葬送的芙莉莲')
  await pickNext()
  await click(`${cdnCardImg}.closest('article').querySelector('.ep-plus')`)
  await waitFor("document.querySelector('.wsrc-episodes button')?.textContent === '第 8 话'")
  assert.deepEqual(await choices(), [['第 8 话', 'true'], ['第 9 话', 'false']], 'new journal progress must reset a pending next choice')
  await closeWatch()
  await click(`${cdnCardImg}.closest('article').querySelector('.ep-minus')`)
  await waitFor("!!document.querySelector('button[title=\"挑个源看第 7 话\"]')")

  const labels = () => read("Array.from(document.querySelectorAll('.trk-marks .rank-stamp,.list-season.rank-stamp'), n => n.textContent)")
  assert.equal(await read("document.querySelector('.anime-order .on').textContent"), '今日优先')
  const titles = () => read("Array.from(document.querySelectorAll('.trk-title,.trk-list-title'), n => n.title)")
  const newest = ['夏目友人帐', '摇曳露营△', '葬送的芙莉莲']
  await choose('加入时间')
  assert.deepEqual(await titles(), newest)
  assert.deepEqual(await labels(), [])
  await choose('最早')
  assert.deepEqual(await titles(), [...newest].reverse())
  const edit = await read(`fetch('/api/tracks/102', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'plan', userTags: ['露营'], createdAt: Date.UTC(2012, 3, 1) })
  }).then(r => r.json())`)
  assert.equal(edit.createdAt, Date.UTC(2012, 3, 1))
  assert.equal(edit.status, 'plan')
  assert.deepEqual(edit.userTags, ['露营'])
  await window.reload()
  await waitFor("document.querySelectorAll('.trk-title').length === 3")
  assert.deepEqual(await titles(), [...newest].reverse())
  await choose('最新')
  await choose('列表')
  assert.deepEqual(await titles(), newest)
  assert.deepEqual(await labels(), [])
  await choose('卡片')
  console.log('PASS tracks added: insertion order after cover and progress edits, reverse, reload, list, season stamps')
  await fillQuery('夹具别名')
  await choose('首播')
  const dates = ['2026-09-01', '2026-09-08', '2026-09-18']
  assert.deepEqual(await labels(), [...dates].reverse())
  await choose('首播')
  assert.deepEqual(await labels(), [...dates].reverse())
  await choose('最早')
  assert.deepEqual(await labels(), dates)
  assert.equal(await read("document.querySelector('.anime-order .on').ariaLabel"), '首播，最早优先')
  await choose('列表')
  assert.deepEqual(await labels(), dates)
  await choose('时间线')
  assert.equal(await read("!!document.querySelector('.anime-order')"), false)
  await choose('卡片')
  assert.deepEqual(await labels(), dates)
  await choose('热度')
  assert.deepEqual(await labels(), Array(3).fill('暂无人数'))
  await choose('评分')
  assert.deepEqual(await labels(), ['★ 9.0', '★ 8.0', '★ 7.0'])
  await choose('今日优先')
  assert.equal(await query(), '夹具别名')
  await fillQuery('')
  console.log('PASS tracks order: same-season dates, card/list/timeline, missing counts, score and search')

  const searchGeometry = () => read(`(() => {
    const input = document.querySelector('#trkSearch')
    const field = input.parentElement
    const clear = field.querySelector('.search-clear')
    const bounds = el => {
      if (!el) return null
      const { left, right, top, width } = el.getBoundingClientRect()
      return { left, right, top, width }
    }
    return { field: bounds(field), input: bounds(input), clear: bounds(clear), next: bounds(field.nextElementSibling) }
  })()`)
  const longQuery = '魔法少女什么的已经够了啦'.repeat(6)
  // 筛选过后可能没有卡片；固定页面滚动槽只为测输入框本身有没有跳动。
  await read("document.body.style.minHeight = '200vh'")
  await read('document.fonts.ready.then(() => true)')
  for (const width of [1360, 961, 390]) {
    window.setContentSize(width, 980)
    await waitFor(`innerWidth === ${width} && !!document.querySelector('#trkSearch') &&
      Boolean(document.querySelector('.sketch-hero #trkSearch')) === ${width >= 961}`)
    const empty = await searchGeometry()
    await read("document.querySelector('#trkSearch').focus()")
    await window.webContents.insertText(longQuery)
    await waitFor(`document.querySelector('#trkSearch').value === ${JSON.stringify(longQuery)} &&
      !!document.querySelector('.search-clear')`)
    const filled = await searchGeometry()
    const clipEdge = filled.input.right
    const clearEdge = filled.clear.left
    console.log(`SEARCH_CLEAR_LAYOUT ${width}px: inputRight=${clipEdge}, clearLeft=${clearEdge}`)
    assert(clipEdge <= clearEdge, 'long input and clear button must occupy separate areas')
    assert(filled.input.width > 0 && filled.clear.right <= filled.field.right)
    assert.deepEqual(filled.field, empty.field, 'typing must not resize the search field')
    assert.deepEqual(filled.input, empty.input, 'the clear button slot must be reserved when empty')
    assert.deepEqual(filled.next, empty.next, 'typing must not move the neighboring filter')
    await waitFor("document.querySelector('#trkSearch').scrollLeft > 0")
    await read("document.querySelector('#trkSearch').scrollLeft = 0")
    assert.equal(await read("document.querySelector('#trkSearch').scrollLeft"), 0)
    assert.deepEqual((await searchGeometry()).clear, filled.clear, 'only the text may scroll')
    assert.equal(await query(), longQuery, 'scrolling must not truncate the query')
    await click("document.querySelector('#trkSearch + .search-clear')")
    await waitFor("document.querySelector('#trkSearch').value === '' && document.querySelectorAll('main article').length === 3")
  }
  await read("document.body.style.minHeight = ''")
  window.setContentSize(1360, 980)
  await waitFor("innerWidth === 1360 && !!document.querySelector('.sketch-hero #trkSearch')")
  console.log('PASS tracks search: fixed clear slot, horizontal text scroll and reset at 1360/961/390px')

  await click("Array.from(document.querySelectorAll('button.tabf')).find(button => button.textContent.trim().startsWith('在看'))")
  await waitFor("document.querySelector('.tabf.on')?.textContent.trim().startsWith('在看') && document.querySelectorAll('main article').length === 1")
  assert((await selected()).startsWith('在看'))
  assert.equal(await cards(), 1)
  await fillQuery('芙莉莲')
  await waitFor("document.querySelector('#trkSearch')?.value === '芙莉莲'")
  assert.equal(await query(), '芙莉莲')
  await click("document.querySelector('a[href=\"/#/\"]')")
  await waitFor("document.querySelector('main h1')?.textContent === '番剧周历'")
  await click("document.querySelector('a[href=\"/#/tracks\"]')")
  await waitFor("document.querySelector('main h1')?.textContent === '我的追番' && document.querySelectorAll('main article').length > 0")
  assert((await selected()).startsWith('在看'), 'returning to tracks must keep the selected watching filter')
  assert.equal(await cards(), 1, 'returning to tracks must not expand back to all three records')
  assert.equal(await query(), '芙莉莲', 'returning to tracks must keep the entered search query')
  console.log('PASS tracks navigation: watching filter, search query and one-card list survive calendar round trip')
  await click("Array.from(document.querySelectorAll('button.tabf')).find(button => button.textContent.trim().startsWith('全部'))")
  await waitFor("document.querySelector('.tabf.on')?.textContent.trim().startsWith('全部') && document.querySelectorAll('main article').length === 1")
  assert.equal(await cards(), 1, 'changing status must not clear the active search')
  await click("document.querySelector('button[aria-label=\"清空搜索\"]')")
  await waitFor("document.querySelector('#trkSearch')?.value === '' && document.querySelectorAll('main article').length === 3")
  assert.equal(await query(), '')
  assert.equal(await cards(), 3, 'clear search must restore the full list')
  console.log('PASS tracks navigation: clear search restores all three records')
  await click("Array.from(document.querySelectorAll('button.tabf')).find(button => button.textContent.trim().startsWith('在看'))")
  await fillQuery('芙莉莲')
  await waitFor("document.querySelector('#trkSearch')?.value === '芙莉莲' && document.querySelectorAll('main article').length === 1")
  const otherTab = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } })
  await otherTab.loadURL(origin + '/__agent-test/login/bob')
  await waitFor("document.querySelector('main')?.textContent.includes('另一位用户的条目') && document.querySelectorAll('main article').length === 1")
  assert((await selected()).startsWith('全部'), 'account switch must select the new owner context')
  assert.equal(await query(), '', 'account switch must clear the previous query')
  await waitFor(diskCover + '?.complete')
  const bobStoredWidth = await read("fetch('/api/tracks/102/cover-file?bob-proof=1', { cache: 'no-store' }).then(response => response.blob()).then(createImageBitmap).then(image => image.width)")
  assert.equal(bobStoredWidth, 1, 'Bob fixture must have his own replacement image')
  assert.equal(await read(diskCover + '.naturalWidth'), 1, 'account switch must display the new account cover')
  const bobCoverSrc = await read(diskCover + ".getAttribute('src')")
  assert.notEqual(bobCoverSrc, aliceCoverSrc, 'different accounts with the same track and timestamp need distinct image addresses')
  await otherTab.loadURL(origin + '/__agent-test/login/alice')
  await waitFor("document.querySelectorAll('main article').length === 3")
  assert((await selected()).startsWith('全部'))
  assert.equal(await query(), '', 'switching back must not revive the previous owner context')
  otherTab.destroy()
  console.log('PASS tracks navigation: cross-tab owner changes start with empty context in the original page')
  await click("Array.from(document.querySelectorAll('button.tabf')).find(button => button.textContent.trim().startsWith('在看'))")
  await fillQuery('芙莉莲')
  await waitFor("document.querySelector('#trkSearch')?.value === '芙莉莲' && document.querySelectorAll('main article').length === 1")
  await click("Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === '退出登录')")
  await waitFor("Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === '登录 / 注册')")
  await click("document.querySelector('a[href=\"/#/tracks\"]')")
  await waitFor("document.querySelector('main h1')?.textContent === '我的追番'")
  await waitFor("document.querySelector('.tabf.on')?.textContent.trim().startsWith('全部') && document.querySelector('#trkSearch')?.value === '' && document.querySelectorAll('main article').length === 0")
  assert((await selected()).startsWith('全部'), 'logout must clear the previous account filter')
  assert.equal(await cards(), 0)
  assert.equal(await query(), '', 'logout must clear the previous account search query')
  console.log('PASS tracks navigation: logout resets the previous account filter and query')
  await window.loadURL(origin + '/u/ui_alice')
  await waitFor(`!!${cdnCardImg}`)
  const publicImage = await imageReady(cdnCardImg)
  assert(publicImage.width > 0, 'CDN_WEBP_MUST_DECODE_ON_PUBLIC_TRACK_CARD')
  assert.equal(publicImage.policy, 'no-referrer')
  console.log('PASS tracks cover: CDN WebP decodes in the public notebook after logout')
  console.log('TRACKS_COVER_REFERER_COMPLETE')
  console.log('TRACKS_COVER_REFRESH_COMPLETE')
  console.log('TRACKS_NAVIGATION_CASES=5')
  window.destroy()
}

main().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
