const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow } = require('electron')

const origin = process.env.AGENT_UI_BROWSER_ORIGIN
assert(origin && new URL(origin).hostname === 'agent-phase4.localhost')
app.setPath('userData', process.argv[2])
app.commandLine.appendSwitch('disable-gpu')
app.on('window-all-closed', () => {})

async function main() {
  await app.whenReady()
  const scenes = [
    { name: 'desktop horizontal', width: 1360, height: 980, layout: '横向' },
    { name: 'desktop vertical', width: 1360, height: 980, layout: '纵向' },
    { name: 'narrow vertical', width: 390, height: 844 },
    { name: 'small vertical', width: 375, height: 667, checkScope: true },
  ]
  // Windows 隐藏窗口不会推进平滑滚动的合成帧，离屏绘制仍能测量实际滚动位置
  const window = new BrowserWindow({
    show: false, useContentSize: true, width: 1360, height: 980,
    webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false },
  })
  let completed = 0
  for (const scene of scenes) {
    window.setContentSize(scene.width, scene.height)
    window.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, done) => {
      done({ cancel: new URL(request.url).origin !== origin })
    })
    const read = expression => window.webContents.executeJavaScript(expression)
    const waitFor = async expression => {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        if (await read(expression)) return
        await delay(25)
      }
      throw new Error('CALENDAR_TODAY_DOM_TIMEOUT: ' + expression)
    }
    const click = expression => read(`(() => { const button = ${expression}; if (!button) throw new Error('CALENDAR_TODAY_BUTTON_MISSING'); button.click() })()`)
    const button = text => `Array.from(document.querySelectorAll('button')).find(element => element.textContent.trim() === ${JSON.stringify(text)} || element.getAttribute('aria-label') === ${JSON.stringify(text)})`
    const settleScroll = async () => {
      let last = NaN, stable = 0
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const next = await read('window.scrollY')
        stable = Math.abs(next - last) < 0.25 ? stable + 1 : 0
        last = next
        if (stable >= 6) return
        await delay(40)
      }
      throw new Error('CALENDAR_TODAY_SCROLL_NOT_SETTLED')
    }
    if (scene.width === 390) {
      await read(`(() => {
        const entry = JSON.parse(localStorage.getItem('mt_cache:calendar'))
        entry.data.updatedAt -= 30 * 60_000
        entry.data.data[0].items[0].name_cn = 'OLD_CALENDAR'
        localStorage.setItem('mt_cache:calendar', JSON.stringify(entry))
      })()`)
    }
    await window.loadURL(origin + '/')
    await waitFor("document.querySelector('.day-head') && document.querySelector('.calendar-search input')")
    if (await read("!!document.querySelector('.sp, .announcement-backdrop')")) {
      await read("document.querySelector('.sp')?.click()")
      await waitFor(button('知道啦'))
      await click(button('知道啦'))
    }
    assert(await read("document.querySelectorAll('.week-scope input')[1].disabled"))
    if (scene.width === 390) {
      await waitFor("!localStorage.getItem('mt_cache:calendar').includes('OLD_CALENDAR')")
      const checks = "performance.getEntriesByType('resource').filter(e => e.name.includes('/api/calendar?snapshot=1')).length"
      await waitFor(checks + ' >= 1')
      await waitFor("!document.body.textContent.includes('OLD_CALENDAR')")
      const before = await read(checks)
      await read(`(() => {
        const next = JSON.parse(localStorage.getItem('mt_cache:calendar')).data
        next.updatedAt += 30 * 60_000
        next.data[0].items[0].name_cn = 'JANUARY_UPDATE'
        const original = window.fetch
        window.fetch = async (url, options) => {
          const response = await original(url, options)
          if (!String(url).startsWith('/api/calendar?snapshot=1')) return response
          window.fetch = original
          return Response.json(next)
        }
      })()`)
      await read("Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange'))")
      await waitFor(checks + ' > ' + before)
      await waitFor("document.body.textContent.includes('JANUARY_UPDATE')")
      await read("delete document.visibilityState; localStorage.removeItem('mt_cache:calendar')")
      console.log('PASS calendar: mobile stale cache replaced and foreground checked again')
    }
    const toolbarBounds = () => read(`(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect()
      const nav = rect('.week-nav'), left = rect('.week-scope').left, right = rect('.week-dates').right
      return { left, right, offset: (left + right - nav.left - nav.right) / 2,
        gap: nav.top - rect('.spine').bottom, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
    })()`)
    const initialBar = await toolbarBounds()
    if (scene.layout) {
      assert(Math.abs(initialBar.offset) < 1, 'scope and weekdays centered together')
      await click(button(scene.layout))
    } else {
      assert(await read("!document.querySelector('.week-layout,.m-find-fab') && !!document.querySelector('.m-bm-find')"))
      await waitFor("document.querySelectorAll('.day-sec .film.is-vertical').length === 7")
      await read("document.querySelectorAll('.day-sec')[1].scrollIntoView({behavior:'instant'})")
      await waitFor("document.querySelector('.dstamp.on')?.getAttribute('aria-controls') === document.querySelectorAll('.day-sec')[1].id")
      assert(await read("document.querySelector('.m-bm').scrollWidth <= document.querySelector('.m-bm').clientWidth"))
      console.log('PASS calendar: continuous week, scroll follows second heading, find in bottom bar')
    }
    {
      await waitFor("document.querySelectorAll('.day-sec').length === 7")
      await click("document.querySelector('.dstamp[aria-label^=周五]:not(.today)') || document.querySelector('.dstamp:not(.today)')")
      await settleScroll()
      assert.equal(await read("document.querySelector('.dstamp.on').classList.contains('today')"), false)
      await waitFor("!!document.querySelector('.week-nav.is-pinned')")
      const pinned = await toolbarBounds()
      assert.equal(pinned.overflow, 0)
      assert.equal(pinned.left, initialBar.left)
      assert.equal(pinned.right, initialBar.right)
      if (scene.layout) assert(Math.abs(pinned.gap) < 1, 'toolbar flush with site header')
      await click("document.querySelector('.dstamp.today')")
      await settleScroll()
      const geometry = await read(`(() => {
        const id = new Date(Date.now() + 28800000).getUTCDay() || 7
        const heading = document.querySelector('#day-sec-' + id + ' .day-head')
        const topbar = Array.from(document.querySelectorAll('.spine,.m-top')).find(element => element.getBoundingClientRect().height > 0)
        const rect = heading.getBoundingClientRect()
        return { text: heading.textContent, top: rect.top, bottom: rect.bottom, barBottom: Math.max(topbar.getBoundingClientRect().bottom, document.querySelector('.week-nav').getBoundingClientRect().bottom), viewportHeight: innerHeight, viewportWidth: innerWidth, scrollY }
      })()`)
      console.log('GEOMETRY ' + scene.name + ' ' + JSON.stringify(geometry))
      assert(geometry.text.includes('今天'), scene.name + ': must reach today')
      assert(geometry.top >= geometry.barBottom + 1, scene.name + ': today heading must stay below the sticky topbar')
      assert(geometry.bottom < geometry.viewportHeight, scene.name + ': full today heading must remain in the viewport')
      await read('window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" })')
      const visibleBackButtons = `Array.from(document.querySelectorAll('.sketch-dock, .back-to-top')).filter(
        el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible')`
      await waitFor(`scrollY >= innerHeight && (${visibleBackButtons}).length === 1`)
      if (!scene.layout) assert(await read("!!document.querySelector('.m-bm-back .back-to-top')"))
      const backButton = `(${visibleBackButtons})[0]`
      assert.equal(await read(`${backButton}.matches('.sketch-dock')`),
        await read('matchMedia("(min-width: 961px) and (hover: hover)").matches'))
      const hit = await read(`(() => {
        const element = ${backButton}
        const { x, y, width, height } = element.getBoundingClientRect()
        return x > innerWidth / 2 && !element.innerText.includes('回到顶部') &&
          element.getAttribute('aria-label') === '回到顶部' && !!element.querySelector('use[href="#i-arrow-up-to-line"]') &&
          element.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      })()`)
      assert(hit, scene.name + ': the right-side return icon must be visible, named and reachable')
      await click(backButton)
      await settleScroll()
      assert((await read('window.scrollY')) < 1, scene.name + ': return-to-top must still work')
      await waitFor(`(${visibleBackButtons}).length === 0`)
      assert(await read("document.activeElement.matches('main.sheet')"), scene.name + ': focus returns to page content')
      console.log('PASS calendar today: ' + scene.name + ' date visible and return-to-top preserved')
    }
    if (scene.checkScope) {
      await read("localStorage.setItem('calendar-layout','horizontal')")
      await read("fetch('/__agent-test/login/alice', {redirect:'manual'}).then(() => true)")
      await window.loadURL(origin + '/?scope')
      await waitFor("document.querySelectorAll('.week-scope input')[1]?.disabled === false && !!document.querySelector('.dstamp')")
      const day = name => `document.querySelector('.dstamp[aria-label^="${name}"]')`
      const scope = index => `document.querySelectorAll('.week-scope input')[${index}]`
      const rects = () => read("Array.from(document.querySelectorAll('.week-scope label,.dstamp.today,.week-layout button')).map(el=>el.getBoundingClientRect().toJSON())")
      assert.equal(await read("document.querySelector('#day-sec-7 .week-time').textContent"), '次日 01:00')
      await click(day('周三'))
      await settleScroll()
      const initial = await rects()
      await click(scope(1))
      await waitFor("document.querySelectorAll('#day-sec-3 .poster').length === 1")
      assert.deepEqual(await rects(), initial)
      assert.equal(await read("document.querySelector('#day-sec-3 .week-time').textContent"), '预计 20:55')
      const card = await read(`(() => {
        const poster = document.querySelector('#day-sec-3 .poster')
        const cover = poster.querySelector('.cover').getBoundingClientRect()
        const [watch, bgm] = poster.querySelectorAll('.poster-watch .btn')
        const range = document.createRange()
        range.selectNodeContents(watch.querySelector('span'))
        return { aspect: cover.width / cover.height, label: watch.innerText.trim(), lines: range.getClientRects().length,
          fits: watch.scrollWidth <= watch.clientWidth && watch.offsetWidth > bgm.offsetWidth }
      })()`)
      assert(Math.abs(card.aspect - 0.75) < 0.001 && card.label === '继续看' && card.lines === 1 && card.fits, JSON.stringify(card))
      console.log('PASS calendar card', card)
      assert(await read("!!document.querySelector('.cover-ph') && document.documentElement.scrollWidth <= innerWidth"))
      await click(scope(0))
      await waitFor("document.querySelectorAll('#day-sec-3 .poster').length === 4")
      assert.deepEqual(await rects(), initial)
      await click(day('周五'))
      await click(scope(1))
      await waitFor("document.querySelector('#day-sec-5 .week-empty')?.textContent.includes('周五没有追的番')")
      await click(button('看当天全部'))
      await waitFor("document.querySelectorAll('#day-sec-5 .poster').length === 4")
      const search = value => read(`(() => {
        const input = document.querySelector('.calendar-search input')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input, ${JSON.stringify(value)})
        input.dispatchEvent(new Event('input',{bubbles:true}))
      })()`)
      await search('不存在的搜索')
      await waitFor("!!document.querySelector('.calendar-search-empty')")
      assert(await read("document.querySelector('.dstamp.today').disabled"))
      const other = await read("document.querySelector('.dstamp.today').textContent === '周五' ? 4 : 5")
      const term = '周历定位夹具 ' + other + '-'
      await search(term)
      await waitFor(`document.querySelectorAll('.day-sec').length === 1 && !!document.querySelector('#day-sec-${other}')`)
      assert(await read("document.querySelector('.dstamp.today').disabled"))
      await click("document.querySelector('.dstamp.today')")
      assert.equal(await read("document.querySelector('.calendar-search input').value"), term)
      await search('')
      await click(day('周三'))
      await click(scope(1))
      await waitFor("!!document.querySelector('#day-sec-3 .track-btn.on')")
      await click("document.querySelector('#day-sec-3 .track-btn.on')")
      await waitFor(button('移出追番'))
      await click(button('移出追番'))
      await waitFor("document.querySelector('#day-sec-3 .week-empty')?.textContent.includes('周三没有追的番')")
      await window.loadURL(origin + '/?remember')
      await waitFor("document.querySelectorAll('.week-scope input')[1]?.checked && !!document.querySelector('.week-empty')")
      assert(await read("document.querySelectorAll('.day-sec').length === 7 && localStorage.getItem('calendar-layout') === 'horizontal'"))
      await read("document.querySelectorAll('.week-scope input')[1].focus()")
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Left' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Left' })
      await waitFor("document.querySelector('.week-scope input').checked")
      console.log('PASS calendar: keyboard selection and saved scope/layout')
      console.log('PASS calendar: fixed scope, plan status, empty, search, removal, no cover, long title')
    }
    completed++
  }
  assert.equal(completed, scenes.length)
  console.log('CALENDAR_TODAY_CASES_COMPLETE=' + completed)
  window.destroy()
}

main().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
