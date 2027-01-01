const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow } = require('electron')

const origin = process.env.AGENT_UI_BROWSER_ORIGIN
assert(origin && new URL(origin).hostname === 'agent-phase4.localhost')
app.setPath('userData', process.argv[2])
app.commandLine.appendSwitch('disable-gpu')

async function main() {
  await app.whenReady()
  const win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { backgroundThrottling: false } })
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (request, done) => done({ cancel: new URL(request.url).origin !== origin }))

  const read = (fn, ...args) => win.webContents.executeJavaScript(
    '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
  )
  const wait = async (fn, ...args) => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      if (await read(fn, ...args)) return
      await delay(25)
    }
    throw new Error('GOOD_EPISODES_WAIT: ' + fn.toString())
  }
  const open = async (title = '摇曳露营△', episodeCount = 12) => {
    await wait(() => document.querySelectorAll('article').length === 3)
    await read(title => {
      const card = [...document.querySelectorAll('article')].find(el => el.textContent.includes(title))
      card.querySelector('.trk-actions button[title="标记鉴赏神回"], .trk-actions button[title$="集好看"]').click()
    }, title)
    await wait(count => document.querySelectorAll('.ge-ep').length === count, episodeCount)
  }
  const clickEpisodes = (...episodes) => read(numbers => {
    const buttons = document.querySelectorAll('.ge-ep')
    for (const n of numbers) buttons[n - 1].click()
  }, episodes)
  const marked = () => read(() => [...document.querySelectorAll('.ge-ep.on')].map(el => Number(el.textContent)))
  const saved = (id = 102) => read(async id => {
    const response = await (window.__highlightFixture?.fetch ?? window.fetch)(`/api/tracks/${id}/good-episodes`)
    if (!response.ok) throw new Error('GOOD_EPISODES_FIXTURE_READ: ' + response.status)
    return response.json()
  }, id)
  const counts = () => read(() => [window.__highlightFixture.writes, window.__highlightFixture.freshReads])
  const saving = () => read(() => document.querySelector('.ge-save-state')?.textContent)
  const issue = () => read(() => document.querySelector('.ge-save-issue')?.getAttribute('aria-label'))
  const settle = ([writes, reads], added) => wait((w, r) => {
    const probe = window.__highlightFixture
    return probe.writes === w && probe.freshReads > r
  }, writes + added, reads)
  const settledAfter = ([, reads]) => wait(r => window.__highlightFixture.freshReads > r &&
    !document.querySelector('.ge-save-state')?.textContent.includes('正在保存'), reads)
  const draftNote = (episode, text, unmark = false) => read((n, value, remove) => {
    const row = [...document.querySelectorAll('.ge-row')].find(el => Number(el.querySelector('button').textContent) === n)
    const input = row.querySelector('textarea')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    if (remove) row.querySelector('button').click()
  }, episode, text, unmark)

  const installProbe = (id, holdFirst = false) => read((id, holdFirst) => {
    const originalFetch = window.fetch.bind(window)
    const probe = window.__highlightFixture = {
      fetch: originalFetch, writes: 0, edits: [], freshReads: 0, holdRead: holdFirst, holdWrite: holdFirst, failNext: false,
    }
    window.fetch = async (url, init) => {
      if ((url === `/api/tracks/${id}` && init?.method === 'PUT')
        || (url === `/api/tracks/${id}/good-episodes` && init?.method === 'PATCH')) {
        probe.writes++
        if (init.method === 'PATCH') probe.edits.push(...JSON.parse(init.body).edits)
        if (probe.holdWrite) {
          probe.holdWrite = false
          await new Promise((resolve, reject) => {
            const abort = () => reject(init.signal.reason)
            init.signal?.addEventListener('abort', abort, { once: true })
            probe.releaseWrite = () => {
              init.signal?.removeEventListener('abort', abort)
              probe.releaseWrite = undefined
              resolve()
            }
          })
        }
        if (probe.failNext) {
          probe.failNext = false
          return Response.json({ error: '测试维护中' }, { status: 503 })
        }
      }
      if (url !== '/api/tracks') return originalFetch(url, init)
      if (probe.holdRead) {
        probe.holdRead = false
        const response = await originalFetch(url, init)
        const body = await response.text()
        // 要检验版本闸门，而不只是 AbortController：让已经发出的旧快照迟到且仍返回成功。
        await new Promise(resolve => { probe.releaseRead = resolve })
        return new Response(body, { status: response.status, headers: response.headers })
      }
      const response = await originalFetch(url, init)
      await response.clone().text()
      probe.freshReads++
      return response
    }
  }, id, holdFirst)

  await win.loadURL(origin + '/__agent-test/login/alice')
  await open()
  await installProbe(102, true)
  await read(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'mt_cache:tracks:ui_alice', newValue: '{"data":[]}' }))
  })
  await wait(() => !!window.__highlightFixture.releaseRead)
  await clickEpisodes(1)
  await wait(() => !!window.__highlightFixture.releaseWrite)
  await clickEpisodes(2, 3)
  const immediate = await marked()
  assert.deepEqual(await counts(), [1, 0], '后两次点击先排队，不与第一笔并发')
  await read(async () => {
    const response = await window.__highlightFixture.fetch('/api/tracks/102', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goodEpisodes: [4], goodEpisodeNotes: { 4: '来自另一页' } }),
    })
    if (!response.ok) throw new Error('GOOD_EPISODES_FIXTURE_OTHER_WRITE: ' + response.status)
    await response.text()
    window.__highlightFixture.releaseRead()
    await new Promise(resolve => setTimeout(resolve, 50))
  })
  const afterOldRead = await marked()
  await delay(6200)
  assert.equal(await saving(), '正在保存…', '越过旧的 6 秒期限仍等待同一个回执')
  assert.deepEqual(await counts(), [1, 0])
  await read(() => window.__highlightFixture.releaseWrite())
  await settle([0, 0], 2)
  const persisted = await saved()
  console.log('并发回归', JSON.stringify({ immediate, afterOldRead, persisted }))
  assert.deepEqual({ immediate, afterOldRead, persisted }, {
    immediate: [1, 2, 3],
    afterOldRead: [1, 2, 3],
    persisted: { goodEpisodes: [1, 2, 3, 4], goodEpisodeNotes: { 4: '来自另一页' } },
  }, '同一批点击和另一个页面的集数都应该保留')
  await wait(() => document.querySelectorAll('.ge-ep.on').length === 4)

  let before = await counts()
  await read(() => document.querySelectorAll('.ge-view-btn')[1].click())
  const timeButton = selector => read(selector => document.querySelectorAll('.ge-entry')[1].querySelector(selector).click(), selector)
  const changeTime = async (selector, digits) => {
    const startCounts = await counts()
    await timeButton(selector)
    await wait(() => document.querySelectorAll('.ge-wheel').length === 4)
    await read(digits => document.querySelectorAll('.ge-wheel').forEach((wheel, i) => {
      wheel.scrollTop = digits[i] * 36
    }), digits)
    await wait(digits => [...document.querySelectorAll('.ge-wheel .picked')].every((el, i) => Number(el.textContent) === digits[i]), digits)
    await timeButton('.ge-time-save')
    await settle(startCounts, 1)
  }
  await changeTime('.add', [3, 12, 4, 36])
  await changeTime('.add', [18, 5, 20, 42])
  assert.deepEqual((await saved()).goodEpisodeTimes, { 2: [[192, 276], [1085, 1242]] })
  const enterTime = (index, value) => read((index, value) => {
    const input = document.querySelectorAll('.ge-time-field input')[index]
    input.focus()
    input.select()
    document.execCommand('insertText', false, value)
  }, index, value)
  before = await counts()
  await timeButton('.ge-time-chip')
  await enterTime(0, '180:00')
  await timeButton('.ge-time-save')
  assert(await read(() => !!document.querySelector('.ge-time-field input[aria-invalid=true]')))
  await enterTime(0, '0313')
  await enterTime(1, '04:60')
  await timeButton('.ge-time-save')
  assert(await read(() => !!document.querySelector('.ge-time-field input[aria-invalid=true]')))
  await wait(() => !!document.querySelector('#toast-root .err'))
  await enterTime(1, '04:36')
  await wait(() => [...document.querySelectorAll('.ge-wheel')].every((wheel,i) =>
    wheel.scrollTop === [3,13,4,36][i] * 36 && wheel.clientWidth === wheel.offsetWidth &&
    getComputedStyle(wheel).scrollbarWidth === 'none'))
  await timeButton('.ge-time-save')
  await settle(before, 1)
  assert.deepEqual((await saved()).goodEpisodeTimes[2][0], [193, 276])
  before = await counts()
  await timeButton('.ge-time-chip')
  await wait(() => document.querySelector('.ge-time-field input')?.value === '03:13')
  const capturePicker = async width => {
    if (!process.env.GE_PREVIEW_DIR) return
    const rect = await read(() => {
      const { x, y, width, height } = document.querySelector('.ge-picker').getBoundingClientRect()
      return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(width), height: Math.ceil(height) }
    })
    const image = await win.webContents.capturePage(rect)
    require('node:fs').writeFileSync(process.env.GE_PREVIEW_DIR + '/picker-' + width + '.png', image.toPNG())
  }
  await wait(() => !document.querySelector('#toast-root .err'))
  await capturePicker(1280)
  await win.setContentSize(390, 844)
  await wait(() => innerWidth === 390)
  await read(() => document.querySelector('.ge-picker').scrollIntoView({ block: 'center' }))
  await delay(250)
  assert(await read(() => {
    const box = document.querySelector('.ge-picker')
    const body = document.querySelector('.ge-body')
    return box.scrollWidth <= box.clientWidth && body.scrollWidth <= body.clientWidth &&
      [...box.querySelectorAll('.ge-wheel')].every(wheel => wheel.clientHeight === 108)
  }), '手机宽度显示四列时间滚轮且不横向溢出')
  await capturePicker(390)
  await win.setContentSize(1280, 900)
  await wait(() => innerWidth === 1280)
  await timeButton('.ge-time-delete')
  await settle(before, 1)
  assert.deepEqual((await saved()).goodEpisodeTimes, { 2: [[1085, 1242]] })
  console.log('PASS 滚轮新增两段、修改起点、删除单段，服务端回读保留另一段')
  before = await counts()
  const longNote = '怎么说呢，感动到我了，隐瞒自己无法使用能力害怕自己帮不上忙但是还是努力帮忙结果拿了mvp，还被人发现自己用不了能力了。还想再看一次！\n尤其是最后那一幕。\n\n最打动我的是那段犹豫。明明很担心自己会拖后腿，看到同伴需要帮助的时候，还是第一时间冲了上去。\n\n下次重看，想再留意一下大家发现真相时的表情。'
  await draftNote(2, `  ${longNote}  `)
  await read(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  await settle(before, 1)
  assert.deepEqual((await saved()).goodEpisodeNotes, { 2: longNote, 4: '来自另一页' })
  console.log('PASS 关闭弹窗仍保存当前集备注，保留另一集备注')

  await open()
  before = await counts()
  const markEdits = () => read(() => window.__highlightFixture.edits.filter(edit => edit.kind === 'set-mark').length)
  const beforeEdits = await markEdits()
  await read(() => document.querySelector('.ge-ep[data-position="2"]').dispatchEvent(
    new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })))
  await wait(() => !!document.querySelector('.ge-tip-note'))
  assert(await read(text => {
    const note = document.querySelector('.ge-tip-note')
    return note.innerText.endsWith(text) && getComputedStyle(note).whiteSpace === 'pre-wrap'
  }, longNote))
  if (process.env.GE_PREVIEW_DIR) {
    await win.webContents.capturePage()
    await delay(500)
    await win.webContents.capturePage()
    await delay(150)
    const rect = await read(() => {
      const r = document.querySelector('.ge-tip').getBoundingClientRect()
      return { x: Math.floor(r.x)-14, y: Math.floor(r.y)-45, width: Math.ceil(r.width)+28, height: Math.ceil(r.height)+60 }
    })
    const image = await win.webContents.capturePage(rect)
    require('node:fs').writeFileSync(process.env.GE_PREVIEW_DIR + '/tip.png', image.toPNG())
  }
  await read(() => {
    const content = document.querySelector('.ge-tip-content')
    content.style.maxHeight = '120px'
    content.scrollTop = content.scrollHeight
  })
  await delay(100)
  assert(await read(() => document.querySelector('.ge-tip-content')?.scrollTop > 0))
  await read(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  await wait(() => !document.querySelector('.ge-tip'))
  await read(() => document.querySelectorAll('.ge-view-btn')[1].click())
  await wait(() => document.querySelector('.ge-time-chip:not(.add)')?.textContent === '18:05 – 20:42')
  await read(() => document.querySelector('.ge-row-note[data-episode="2"] + .ge-expand').click())
  await wait(() => document.activeElement?.matches('.ge-writing'))
  for (const [width, height] of [[1280, 900], [390, 844]]) {
    win.setContentSize(width, height)
    await wait(w => innerWidth === w, width)
    await delay(350)
    if (process.env.GE_PREVIEW_DIR) {
      await win.webContents.capturePage()
      await delay(500)
    }
    const rect = await read(() => {
      const box = document.querySelector('.ge-writer').getBoundingClientRect()
      return { x: Math.floor(box.x), y: Math.floor(box.y), width: Math.ceil(box.width), height: Math.ceil(box.height) }
    })
    if (process.env.GE_PREVIEW_DIR) {
      await win.webContents.capturePage()
      await delay(150)
      const image = await win.webContents.capturePage(rect)
      require('node:fs').writeFileSync(process.env.GE_PREVIEW_DIR + '/note-' + width + '.png', image.toPNG())
    }
    assert(await read(text => {
      const field = document.querySelector('.ge-writing')
      return field.value === text && field.maxLength >= text.length && field.clientHeight > 450 &&
        field.clientWidth > innerWidth * 0.5 && field.scrollWidth <= field.clientWidth
    }, longNote))
  }
  win.setContentSize(1280, 900)
  await wait(() => innerWidth === 1280)
  await read(() => document.querySelector('.ge-writing-actions button').click())
  await wait(() => !document.querySelector('.ge-writer'))
  await draftNote(2, '这条草稿不该回来', true)
  await wait(() => document.querySelector('.ge-removal-dialog')?.open)
  assert.match(await read(() => document.querySelector('.ge-removal-dialog').textContent), /第 2 集.*重新点亮也无法恢复/)
  assert.equal(await read(() => document.activeElement?.textContent.trim()), '取消')
  await read(() => document.querySelector('.ge-removal-dialog .btn-ghost').click())
  await wait(() => !document.querySelector('.ge-removal-dialog'))
  assert.equal(await markEdits(), beforeEdits, '取消确认不会提交取消点亮')
  assert.equal(await read(() => [...document.querySelectorAll('.ge-row')].find(row => Number(row.querySelector('button').textContent) === 2).querySelector('textarea').value), '这条草稿不该回来')
  assert.equal(await read(() => Number(document.activeElement?.textContent)), 2)
  await read(() => [...document.querySelectorAll('.ge-row-ep')].find(button => Number(button.textContent) === 2).click())
  await wait(() => document.querySelector('.ge-removal-dialog')?.open)
  await read(() => document.querySelector('.ge-removal-dialog .btn-danger').click())
  await wait(() => !document.querySelector('.ge-removal-dialog'))
  await read(() => document.querySelectorAll('.ge-view-btn')[0].click())
  await clickEpisodes(3, 3, 2)
  await settledAfter(before)
  await delay(500)
  assert.equal(await markEdits(), beforeEdits + 4, '有备注的取消只在确认后写入，无备注的仍直接切换')
  assert.deepEqual(await saved(), { goodEpisodes: [1, 2, 3, 4], goodEpisodeNotes: { 4: '来自另一页' } })
  console.log('PASS 草稿同样需要确认；取消保留高亮和备注，确认后删除，重新点亮不恢复备注')

  before = await counts()
  const requestClear = () => read(() => document.querySelector('.ge-clear-all').click())
  await requestClear()
  await wait(() => document.querySelector('.ge-removal-dialog')?.open)
  assert.match(await read(() => document.querySelector('.ge-removal-dialog').textContent), /4 集及其备注/)
  assert.equal(await read(() => document.activeElement?.textContent.trim()), '取消')
  assert.deepEqual(await marked(), [1, 2, 3, 4])
  await read(() => document.querySelector('.ge-removal-dialog .btn-ghost').click())
  await wait(() => !document.querySelector('.ge-removal-dialog'))
  assert.equal(await read(() => document.activeElement?.classList.contains('ge-clear-all')), true)

  await requestClear()
  await wait(() => document.querySelector('.ge-removal-dialog')?.open)
  const keyboard = win.webContents.debugger
  keyboard.attach('1.3')
  await keyboard.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  for (const type of ['rawKeyDown', 'keyUp']) await keyboard.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  keyboard.detach()
  await wait(() => !document.querySelector('.ge-removal-dialog') && !!document.querySelector('.ge-dlg'))
  assert.equal((await counts())[0], before[0])
  assert.deepEqual(await saved(), { goodEpisodes: [1, 2, 3, 4], goodEpisodeNotes: { 4: '来自另一页' } })

  await requestClear()
  await wait(() => document.querySelector('.ge-removal-dialog')?.open)
  await read(() => document.querySelector('.ge-removal-dialog .btn-danger').click())
  await wait(() => !document.querySelector('.ge-removal-dialog'))
  await clickEpisodes(3)
  await settledAfter(before)
  assert.deepEqual(await saved(), { goodEpisodes: [3], goodEpisodeNotes: {} })
  console.log('PASS 误点全部撕掉可按取消或 Esc，确认才清空，之后立刻点亮第 3 集仍正确')

  before = await counts()
  await read(() => {
    window.__highlightFixture.holdWrite = true
    window.__highlightFixture.failNext = true
  })
  await clickEpisodes(5)
  await wait(() => window.__highlightFixture.writes > 0 && !!window.__highlightFixture.releaseWrite)
  await wait(w => window.__highlightFixture.writes === w, before[0] + 1)
  await clickEpisodes(6)
  await read(() => window.__highlightFixture.releaseWrite())
  await settle(before, 2)
  assert.match(await issue(), /测试维护中/)
  assert.equal(await read(() => !!document.querySelector('#toast-root .err')), false)
  assert.deepEqual(await saved(), { goodEpisodes: [3, 6], goodEpisodeNotes: {} })
  await win.reload()
  await open()
  assert.deepEqual(await marked(), [3, 6])
  console.log('PASS 明确的 HTTP 错误不重送，原因在当前弹窗内查看，后续点击照常落库')

  const openLong = () => open('夏目友人帐', 1200)
  const close = () => read(() => document.querySelector('.ge-dlg .dlg-close').click())
  await read(() => {
    const fetch = window.fetch.bind(window)
    const probe = window.__goodEpisodeSaveProbe = { fetch, writes: 0, reads: 0 }
    window.fetch = async (url, init) => {
      if (url === '/api/tracks/102/good-episodes' && init?.method === 'PATCH') {
        probe.writes++
        const { edits: [edit] } = JSON.parse(init.body)
        if (edit.episode === 3) return Response.json({ error: '测试拒绝取消' }, { status: 409 })
        if (edit.episode === 5 || edit.episode === 7 && !probe.failBoth) {
          const response = await fetch(url, init)
          if (!response.ok) return response
        }
        if (edit.episode === 8) {
          const { batchId } = JSON.parse(init.body)
          if (probe.retryId === batchId) return fetch(url, init)
          probe.retryId = batchId
        }
        probe.dropRead = edit.episode === 7
        throw new TypeError('模拟写入响应丢失')
      }
      if (url === '/api/tracks/101/good-episodes' && init?.method === 'PATCH') {
        probe.writes++
        await new Promise(resolve => { probe.release = resolve })
      }
      if (String(url).startsWith('/api/tracks/102/good-episodes?ownerId=')) {
        probe.reads++
        if (probe.dropRead) throw new TypeError('模拟回读也失败')
      }
      return fetch(url, init)
    }
  })
  for (const [reads, expected] of [[1, [3, 5, 6]], [2, [3, 6]]]) {
    await clickEpisodes(5)
    await wait(n => window.__goodEpisodeSaveProbe.reads === n && !document.querySelector('.ge-save-state')?.textContent, reads)
    assert.deepEqual(await marked(), expected)
    assert.deepEqual((await saved()).goodEpisodes, expected)
    assert.equal(await read(() => !!document.querySelector('#toast-root .err')), false)
  }
  console.log('PASS 点亮和取消都已落库但回执丢失，只回读确认，不重复写、不误报')

  await clickEpisodes(7)
  await wait(() => document.querySelectorAll('.ge-ep')[6]?.classList.contains('on') && !document.querySelector('.ge-save-state')?.textContent)
  assert.deepEqual((await saved()).goodEpisodes, [3, 6, 7])
  assert.equal(await read(() => !!document.querySelector('#toast-root .err')), false)
  await clickEpisodes(7)
  await wait(() => !document.querySelectorAll('.ge-ep')[6]?.classList.contains('on') && !document.querySelector('.ge-save-state')?.textContent)
  await read(() => { window.__goodEpisodeSaveProbe.failBoth = true })
  await clickEpisodes(7)
  await wait(() => document.querySelector('.ge-save-issue')?.textContent.trim() === '待确认')
  assert.deepEqual((await saved()).goodEpisodes, [3, 6])
  assert.equal(await read(() => !!document.querySelector('#toast-root .err')), false)
  console.log('PASS 写回执和回读都丢失时由权威列表收口，已保存的标记不弹失败')

  await read(() => { window.__goodEpisodeSaveProbe.failBoth = false })
  for (const expected of [[3, 6, 7], [3, 6]]) {
    await clickEpisodes(7)
    await wait(want => !document.querySelector('.ge-save-state')?.textContent &&
      document.querySelectorAll('.ge-ep')[6]?.classList.contains('on') === want, expected.includes(7))
    assert.deepEqual((await saved()).goodEpisodes, expected)
  }

  for (const expected of [[3, 6, 8], [3, 6]]) {
    const start = await read(() => window.__goodEpisodeSaveProbe.writes)
    await clickEpisodes(8)
    await wait(n => window.__goodEpisodeSaveProbe.writes === n && !document.querySelector('.ge-save-state')?.textContent, start + 2)
    assert.deepEqual((await saved()).goodEpisodes, expected)
  }
  console.log('PASS 请求未送达时，核对后用同一个批次编号补发一次')

  await read(() => {
    const fetch = window.fetch.bind(window)
    window.fetch = async (url, init) => {
      if (url !== '/api/tracks/102/good-episodes' || init?.method !== 'PATCH') return fetch(url, init)
      const { edits: [edit] } = JSON.parse(init.body)
      if (edit.episode !== 9) return fetch(url, init)
      if (!edit.marked) return window.__goodEpisodeSaveProbe.fetch(url, init)
      await new Promise(resolve => { window.__releaseOldMark = resolve })
      return Response.json({ error: '旧的点亮被拒绝' }, { status: 409 })
    }
  })
  await clickEpisodes(9)
  await wait(() => !!window.__releaseOldMark)
  await clickEpisodes(9)
  await read(() => window.__releaseOldMark())
  await wait(() => !document.querySelector('.ge-save-state')?.textContent)
  assert.deepEqual((await saved()).goodEpisodes, [3, 6])
  assert.equal(await read(() => !!document.querySelector('#toast-root .err')), false)
  console.log('PASS 第一次点亮被拒绝，后续取消已保存时不会显示过期的失败原因')

  await close()
  await win.setContentSize(320, 640)
  await open('葬送的芙莉莲', 28)
  await clickEpisodes(1)
  await wait(() => !!window.__goodEpisodeSaveProbe.release)
  assert.equal(await saving(), '正在保存…')
  assert(await read(() => document.querySelector('.ge-save-state').getBoundingClientRect().right
    <= document.querySelector('.ge-dlg .dlg-close').getBoundingClientRect().left), '窄屏保存提示不压住关闭按钮')
  await close()
  await open()
  assert.equal(await saving(), '')
  await clickEpisodes(3)
  await wait(() => document.querySelector('.ge-save-issue')?.getAttribute('aria-label')?.includes('测试拒绝取消'))
  assert.deepEqual(await marked(), [3, 6], '另一部番仍在等待时，这部番取消失败应立即恢复')
  assert.equal((await saving()).trim(), '未保存')
  const sent = await read(() => window.__goodEpisodeSaveProbe.writes)
  await close()
  await open('葬送的芙莉莲', 28)
  assert.equal(await saving(), '正在保存…')
  await read(() => window.__goodEpisodeSaveProbe.release())
  await wait(() => !document.querySelector('.ge-save-state')?.textContent)
  assert.deepEqual((await saved(101)).goodEpisodes, [1])

  await read(() => { Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }) })
  await clickEpisodes(2)
  assert.match(await issue(), /网络已断开/)
  assert.deepEqual(await marked(), [1])
  assert.equal(await read(() => window.__goodEpisodeSaveProbe.writes), sent)
  await read(() => {
    delete navigator.onLine
    window.fetch = window.__goodEpisodeSaveProbe.fetch
    delete window.__goodEpisodeSaveProbe
  })
  console.log('PASS 跨番写入互不等待，服务端拒绝时立即恢复，断网立即提示且不发写请求')

  await read(() => {
    document.querySelectorAll('.ge-ep')[1].click()
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
  })
  await wait(() => document.querySelector('.ge-save-issue')?.getAttribute('aria-label')?.includes('网络恢复后继续保存'))
  assert.deepEqual((await saved(101)).goodEpisodes, [1])
  await read(() => {
    delete navigator.onLine
    window.dispatchEvent(new Event('online'))
  })
  await wait(() => document.querySelectorAll('.ge-ep.on').length === 2 && !document.querySelector('.ge-save-state')?.textContent)
  assert.deepEqual((await saved(101)).goodEpisodes, [1, 2])
  console.log('PASS 点完后、发送前断网，联网事件恢复排队的点亮')

  await close()
  await open()
  await read(() => {
    const fetch = window.fetch.bind(window)
    window.fetch = async (url, init) => {
      const response = await fetch(url, init)
      if (url === '/api/tracks/102/good-episodes' && init?.method === 'PATCH') {
        await response.text()
        window.__savedBeforeReload = true
        await new Promise(() => {})
      }
      return response
    }
  })
  await clickEpisodes(10)
  await wait(() => !!window.__savedBeforeReload)
  await clickEpisodes(11, 12)
  assert.deepEqual(await marked(), [3, 6, 10, 11, 12])
  assert.deepEqual((await saved()).goodEpisodes, [3, 6, 10])
  await win.reload()
  await open()
  await wait(() => document.querySelectorAll('.ge-ep.on').length === 5 && !document.querySelector('.ge-save-state')?.textContent)
  await wait(async () => (await (await fetch('/api/tracks/102/good-episodes')).json()).goodEpisodes.includes(12))
  assert.deepEqual((await saved()).goodEpisodes, [3, 6, 10, 11, 12])
  await clickEpisodes(10, 11, 12)
  await wait(async () => (await (await fetch('/api/tracks/102/good-episodes')).json()).goodEpisodes.length === 2)
  console.log('PASS 刷新前一批已落库未回执，后一批还在排队，刷新后两批结果完整落库')

  const burst = [233, 234, 235, 236, 237, 238]
  await close()
  await win.setContentSize(402, 684)
  await openLong()
  await installProbe(103)
  await read(() => { window.__highlightFixture.holdRead = true })
  await clickEpisodes(...burst)
  await wait(() => !!window.__highlightFixture.releaseRead)
  await read(() => { window.__highlightFixture.holdWrite = true })
  await clickEpisodes(...burst)
  await wait(() => !!window.__highlightFixture.releaseWrite)
  assert.deepEqual(await marked(), [232, 239])
  await close()
  await read(() => { location.hash = '#/' })
  await wait(() => !document.querySelector('.trk-actions'))
  await read(() => { location.hash = '#/tracks' })
  await openLong()
  assert.deepEqual(await marked(), [232, 239], '切回追番时，上一批的点亮回执不能复活正在取消的集数')
  before = await counts()
  await read(() => {
    window.__highlightFixture.releaseRead()
    window.__highlightFixture.releaseWrite()
  })
  await settle(before, 0)
  assert.deepEqual(await marked(), [232, 239])
  assert.deepEqual((await saved(103)).goodEpisodes, [232, 239])
  console.log('PASS 快速取消第 233–238 集，迟到的读取和切回追番都不会重新点亮')

  before = await counts()
  await read(() => document.querySelectorAll('.ge-view-btn')[1].click())
  await read(() => {
    const remove = document.querySelector('.ge-row-ep')
    remove.click()
    remove.click()
  })
  await wait(() => document.querySelector('.ge-removal-dialog')?.open)
  assert.deepEqual((await saved(103)).goodEpisodes, [232, 239])
  assert.equal((await counts())[0], before[0])
  await read(() => document.querySelector('.ge-removal-dialog .btn-danger').click())
  await wait(() => !document.querySelector('.ge-removal-dialog'))
  assert.deepEqual(await read(() => [...document.querySelectorAll('.ge-row-ep')].map(row => Number(row.textContent))), [239])
  await settle(before, 1)
  await win.reload()
  await openLong()
  assert.deepEqual(await marked(), [239])
  assert.deepEqual(await saved(103), { goodEpisodes: [239], goodEpisodeNotes: { 239: '原有备注' } })
  console.log('PASS 只看鉴赏神回时双击取消只删除一次，刷新后只保留第 239 集及备注')

  await installProbe(103)
  const debug = win.webContents.debugger
  debug.attach('1.3')
  await debug.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true })
  const point = selector => read(selector => {
    const control = document.querySelector(selector)
    const r = control.getBoundingClientRect()
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2)
    if (!control.contains(document.elementFromPoint(x, y))) throw new Error(`触点超出 ${selector} 可点击区域 (${x}, ${y})`)
    return { x, y }
  }, selector)
  const touch = (type, pt, timestamp) => debug.sendCommand('Input.dispatchTouchEvent', { type, touchPoints: pt ? [pt] : [], timestamp })
  const tap = async (selector, hold = 40) => {
    const pt = await point(selector)
    const at = Date.now() / 1000
    const down = touch('touchStart', pt, at)
    await delay(hold)
    await Promise.all([down, touch('touchEnd', undefined, at + hold / 1000)])
  }
  const scrollTop = () => read(() => document.querySelector('.ge-body').scrollTop)
  const fillTool = (...values) => read(values => {
    const form = document.querySelector('.ge-tool-form')
    values.forEach((value, i) => { form.querySelectorAll('input')[i].value = value })
    form.requestSubmit()
  }, values)
  const swipeList = async () => {
    const from = await point('.ge-body')
    await touch('touchStart', from)
    for (const delta of [25, 50, 75]) {
      await delay(60)
      await touch('touchMove', { x: from.x, y: from.y - delta })
    }
    await delay(100)
    await touch('touchEnd')
  }
  for (const [width, height, minListHeight] of [[667, 230, 84], [844, 289, 135]]) {
    await win.setContentSize(width, height)
    await wait((w, h) => innerWidth === w && innerHeight === h, width, height)
    await wait(() => document.querySelector('.ge-dlg').getAnimations().every(animation => animation.playState !== 'running'))
    const layout = await read(() => {
      const dlg = document.querySelector('.ge-dlg')
      const { top, bottom } = dlg.getBoundingClientRect()
      const list = document.querySelector('.ge-body')
      const controls = [...document.querySelectorAll('.ge-footer-actions button, .ge-dlg > .dlg-close')]
      return { top, bottom, listHeight: list.clientHeight, hint: getComputedStyle(document.querySelector('.ge-hint')).display,
        controls: controls.map(button => {
          const r = button.getBoundingClientRect()
          return { height: r.height, top: r.top, bottom: r.bottom }
        }) }
    })
    assert(layout.listHeight >= minListHeight && layout.hint === 'none' && layout.top >= 0 && layout.bottom <= height &&
      layout.controls.every(control => control.height >= 44 && control.top >= layout.top && control.bottom <= layout.bottom),
    `短横屏 ${width}×${height} 保留滚动区和完整触控按钮 ${JSON.stringify(layout)}`)
  }
  const footerY = () => read(() => document.querySelector('.ge-footer').getBoundingClientRect().top)
  const footerBeforeSwipe = await footerY()
  await swipeList()
  await wait(() => document.querySelector('.ge-body').scrollTop > 20)
  assert.equal(await footerY(), footerBeforeSwipe, '手势只滚动集数区')
  assert.equal((await counts())[0], 0)
  await tap('.ge-footer [aria-expanded="false"]')
  await wait(() => document.querySelector('.ge-panel-heading')?.textContent === '跳到集号')
  await fillTool('239')
  const notedEp = '[data-position="239"]'
  const protectedScroll = await scrollTop()
  await tap(notedEp)
  await wait(() => document.querySelector('.ge-removal-dialog')?.open)
  assert.match(await read(() => document.querySelector('.ge-removal-dialog .dlg-title').textContent), /第 239 集/)
  await tap('.ge-removal-dialog .btn-ghost')
  await wait(() => !document.querySelector('.ge-removal-dialog'))
  assert.equal(await scrollTop(), protectedScroll)
  assert.equal(await read(() => document.activeElement?.dataset.position), '239')
  await tap(notedEp + ' + .ge-ep-info')
  await wait(() => document.querySelector('.ge-panel .ge-tip-note')?.textContent.includes('原有备注'))
  assert(await read(() => {
    const panel = document.querySelector('.ge-panel').getBoundingClientRect()
    const list = document.querySelector('.ge-content').getBoundingClientRect()
    return panel.top >= list.top - 1 && panel.bottom <= list.bottom + 1
  }), '章节卡保持在横屏中央区域内')
  await tap('.ge-panel .ge-chapter-mark')
  await wait(() => document.querySelector('.ge-removal-dialog')?.open)
  await tap('.ge-removal-dialog .btn-ghost')
  await wait(() => !document.querySelector('.ge-removal-dialog'))
  assert.equal(await read(() => document.activeElement?.classList.contains('ge-chapter-mark')), true)
  assert.equal(await scrollTop(), protectedScroll)
  assert.equal((await counts())[0], 0, '集号与章节卡的取消确认均不发写请求')
  assert.deepEqual((await saved(103)).goodEpisodeNotes, { 239: '原有备注' })
  await tap('.ge-panel-close')
  await tap('.ge-view-btn[aria-pressed="false"]')
  await wait(() => !!document.querySelector('.ge-row-note'))
  assert(await read(() => {
    const row = document.querySelector('.ge-row').getBoundingClientRect()
    const list = document.querySelector('.ge-body').getBoundingClientRect()
    return row.top >= list.top && row.bottom <= list.bottom
  }), '横屏只看鉴赏神回可显示完整备注行')
  await tap('.ge-view-btn[aria-pressed="false"]')
  console.log('PASS 两种短横屏手势可滚动、底栏可用，集号和章节卡取消确认保留备注及位置')

  await win.setContentSize(402, 684)
  await wait(() => innerWidth === 402 && innerHeight === 684)
  await read(() => { document.querySelector('.ge-body').scrollTop = 0 })
  const ep = '[data-position="1000"]'
  const info = `${ep} + .ge-ep-info`
  await delay(400)
  await swipeList()
  await wait(() => document.querySelector('.ge-body').scrollTop > 0)
  assert.equal((await counts())[0], 0, '滑动集数不触发标记')
  await tap('.ge-footer [aria-expanded="false"]')
  await wait(() => document.querySelector('.ge-panel-heading')?.textContent === '跳到集号')
  await fillTool('1000')
  const jumpTop = await scrollTop()
  assert(jumpTop > 4000, '跳到第 1000 集，不用滚回顶部')
  const writeCount = (await counts())[0]
  await tap(ep, 600)
  assert.equal((await counts())[0], writeCount, '旧的长按动作不会误点亮')
  await tap(info)
  await wait(() => document.querySelector('.ge-panel .ge-tip-head')?.textContent.startsWith('EP 1000'))
  assert.equal((await counts())[0], writeCount, '查看章节没有发写请求')
  assert.equal(await scrollTop(), jumpTop)
  before = await counts()
  await tap('.ge-panel .ge-action-primary')
  await wait(() => document.querySelector('[data-position="1000"]').getAttribute('aria-pressed') === 'true')
  await settle(before, 1)
  assert.equal(await scrollTop(), jumpTop)
  assert.equal(await read(() => !!document.querySelector('.ge-panel')), false)

  before = await counts()
  await tap('[data-position="999"]')
  await wait(() => document.querySelector('[data-position="999"]').getAttribute('aria-pressed') === 'true')
  assert.equal(await read(() => !!document.querySelector('.ge-panel')), false)
  await settle(before, 1)
  await read(async () => {
    const raw = window.__highlightFixture.fetch
    const res = await raw('/api/tracks/103', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goodEpisodes: [239, 999, 1000, 1001], goodEpisodeNotes: { 239: '原有备注', 1001: '另一端的备注' } }),
    })
    if (!res.ok) throw new Error('GOOD_EPISODES_RANGE_FIXTURE_WRITE: ' + res.status)
  })
  before = await counts()
  await tap('.ge-footer .ge-action-primary')
  await wait(() => !!document.querySelector('.ge-tool-form'))
  await fillTool('1002', '999')
  assert.match(await read(() => document.querySelector('.ge-tool-error').textContent), /结束集/)
  assert.equal((await counts())[0], before[0])
  await fillTool('999', '1002')
  await settle(before, 1)
  assert.equal(await scrollTop(), jumpTop)
  assert.deepEqual(await saved(103), {
    goodEpisodes: [239, 999, 1000, 1001, 1002], goodEpisodeNotes: { 239: '原有备注', 1001: '另一端的备注' },
  })
  await win.setContentSize(320, 640)
  assert(await read(() => {
    const dialog = document.querySelector('.ge-dlg').getBoundingClientRect()
    const grid = document.querySelector('.ge-body')
    const controls = [...document.querySelectorAll('.ge-footer-actions button')]
    return grid.scrollWidth <= grid.clientWidth && controls.every(button => {
      const bounds = button.getBoundingClientRect()
      return bounds.left >= dialog.left && bounds.right <= dialog.right
    })
  }), '320px 视口下集数网格和底栏都能完整显示')
  debug.detach()
  await win.reload()
  await openLong()
  // 刷新可以先展示缓存，等版本校验载入已保存的区间后再核对整组标记。
  await wait(() => document.querySelector('[data-position="1002"]')?.getAttribute('aria-pressed') === 'true')
  assert.deepEqual(await marked(), [239, 999, 1000, 1001, 1002])
  console.log('PASS 触摸跳到第 1000 集，点集号一触标记，资料与长按不写入，区间一次保存且保留另一端的备注')
  win.destroy()
}

main().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
