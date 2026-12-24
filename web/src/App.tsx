import { useIsWide } from './useMediaQuery'
import { openFeedback, feedbackApi } from './feedback'
import type { FeedbackContext } from '../shared/feedback'
// 应用外壳 —— 皮肤 = 原型稿的「书脊 + 内页」骨架：桌面左侧书脊侧栏（索引贴导航 + 用户卡），
// 移动端顶栏 + 底部标签栏（CSS 切换，不写 JS 分支）。这里只管壳、固定页面路由、
// 全局登录弹窗、密保提示和便签 Toast。
import { lazy, Suspense, type ComponentType, useCallback, useEffect, useRef, useState } from 'react'
import { auth, captureInviteFromLocation, useAuth } from './auth'
import type { AuthMode } from './AuthModal'
import { CalendarPage } from './CalendarPage'
import { NagBar } from './NagBar'
import { AGENT_ENABLED, COMMUNITY_ENABLED, ORDER_JUDGE_ENABLED, REWARDS_ENABLED, navigate, useRoute, type Route } from './router'
import { tracksNavigationForOwner, type TracksNavigationMemory } from './tracks/navigationMemory'
import { Ic, SketchSprite, type SketchIconName } from './SketchIcon'
import { Splash } from './Splash'
import { Popover } from './Popover'
import { toast, ToastRoot } from './Toast'
import { openAgent } from './agent/navigation'
import { CANCEL_WATCH_EVENT, OPEN_EVENT, WATCH_EVENT, cancelWatchLogin, openFindAnime, type WatchRequest } from './findAnimeEvents'
import { readWatchIntent } from './watchIntent'
import logoUrl from './assets/logo-64.webp'

// Vite 可能把 import 后的 then 移进预加载回调，必须在外层捕获 CSS 分片失败
function lazyPage<P extends object>(load: () => Promise<ComponentType<P>>, Failure: ComponentType<P> = PageLoadError) {
  return lazy<ComponentType<P>>(async () => {
    try {
      return { default: await load() }
    } catch (error) {
      console.error('[route] 页面加载失败', error)
      return { default: Failure }
    }
  })
}

function PageLoadError() {
  return (
    <div role="alert">
      {navigator.onLine ? '页面加载失败' : '网络已断开，联网后再刷新'}
      <button type="button" className="btn btn-sm" onClick={() => location.reload()}>刷新页面</button>
    </div>
  )
}

function FeedbackLoadError({ dialog, onClose }: { dialog?: boolean; onClose?: () => void }) {
  if (!dialog) return <PageLoadError />
  return (
    <div className="dlg-backdrop open">
      <div className="dlg" role="dialog" aria-modal="true" aria-label="反馈与建议"
        onKeyDown={event => { if (event.key === 'Escape') onClose?.() }}>
        <div role="alert">
          {navigator.onLine ? '反馈与建议加载失败' : '网络已断开，联网后再刷新'}
          <div className="dlg-actions">
            <button type="button" className="btn btn-sm" autoFocus aria-label="关闭反馈" onClick={onClose}>关闭</button>
            <button type="button" className="btn btn-sm" onClick={() => location.reload()}>刷新页面</button>
          </div>
        </div>
      </div>
    </div>
  )
}

const FeedbackPanel = lazyPage(async () => (await import('./FeedbackPanel')).FeedbackPanel, FeedbackLoadError)
const CatalogPage = lazyPage(async () => (await import('./CatalogPage')).CatalogPage)
const CalendarHistoryPage = lazyPage(async () => (await import('./CalendarHistoryPage')).CalendarHistoryPage)
const CommunityPage = lazyPage(async () => (await import('./CommunityPage')).CommunityPage)
const RewardsPage = lazyPage(async () => (await import('./RewardsPage')).RewardsPage)
const SettingsPage = lazyPage(async () => (await import('./SettingsPage')).SettingsPage)
const TracksPage = lazyPage(async () => (await import('./TracksPage')).TracksPage)
const OrderJudgePage = lazyPage(async () => (await import('./orderJudge/OrderJudgePage')).OrderJudgePage)
const RoomPage = lazyPage(async () => (await import('./RoomPage')).RoomPage)
const AuthModal = lazyPage(async () => (await import('./AuthModal')).AuthModal, () => null)
const ResetPasswordDialog = lazyPage(async () => (await import('./ResetPasswordDialog')).ResetPasswordDialog, () => null)
const AnnouncementModal = lazyPage(async () => (await import('./AnnouncementModal')).AnnouncementModal, () => null)
const FindAnime = lazyPage(async () => (await import('./FindAnime')).FindAnime, () => null)
const AgentEntry = lazyPage(async () => (await import('./agent/AgentEntry')).AgentEntry, () => null)

// 各页书脊的小 accents：胶带色 / 印章 / 拟声词（原型稿逐页配置）
const SPINE: Record<Route, { tape: string; stamp: string; stampCls: string; kira: string }> = {
  calendar: { tape: 'tape tl teal', stamp: '紗霧', stampCls: 'st-sakura', kira: 'キラキラ…' },
  catalog: { tape: 'tape tl gold', stamp: '图鉴', stampCls: 'st-teal', kira: 'パラパラ…' },
  history: { tape: 'tape tl teal', stamp: '往期', stampCls: 'st-sakura', kira: 'キラキラ…' },
  tracks: { tape: 'tape tl gold', stamp: '在看', stampCls: 'st-teal', kira: 'キラキラ…' },
  rewards: { tape: 'tape tl lav', stamp: '福利', stampCls: 'st-sakura', kira: 'ポンッ…' },
  community: { tape: 'tape tl teal', stamp: '同好', stampCls: 'st-sakura', kira: 'わくわく…' },
  feedback: { tape: 'tape tl teal', stamp: '反馈', stampCls: 'st-teal', kira: 'サラサラ…' },
  judge: { tape: 'tape tl gold', stamp: '接单', stampCls: 'st-teal', kira: 'カキカキ…' },
  room: { tape: 'tape tl teal', stamp: '放映', stampCls: 'st-sakura', kira: 'ジーッ…' },
  settings: { tape: 'tape tl', stamp: '整理', stampCls: 'st-gold', kira: 'サラサラ…' },
}

const ROUTE_HREF: Record<Route, string> = {
  // 用根路径作为站内入口，避免从 `/u/:username` 打开时把用户 pathname 带到别的页面。
  calendar: '/#/',
  catalog: '/#/anime',
  history: '/#/history',
  tracks: '/#/tracks',
  rewards: '/#/rewards',
  community: '/#/community',
  settings: '/#/settings',
  feedback: '/#/feedback',
  judge: '/#/judge',
  room: '/#/room',
}

declare global {
  interface Window {
    __mtAppReady?: () => void
  }
}

export default function App({ splashArt }: { splashArt: string | null }): JSX.Element {
  useEffect(() => { window.__mtAppReady?.() }, [])
  const route = useRoute()
  const { user, ready, dailyReward } = useAuth()
  const tracksMemory = useRef<TracksNavigationMemory | null>(null)
  const tracksNavigation = tracksNavigationForOwner(tracksMemory.current, user?.id ?? null)
  tracksMemory.current = tracksNavigation
  const [feedbackUnread, setFeedbackUnread] = useState(0)
  const [mUserOpen, setMUserOpen] = useState(false)
  const mUserBtn = useRef<HTMLButtonElement>(null)
  const [feedbackOpen, setFeedbackOpen] = useState<FeedbackContext | null>(null)
  const [resetToken, setResetToken] = useState(() => new URLSearchParams(window.location.search).get('reset') ?? '')
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has('reset')) return
    // 令牌已在内存里，立刻从地址栏抹掉，避免进历史记录或被截图 / 转发带走。
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`)
  }, [])
  useEffect(() => {
    const onFeedback = (event: Event): void => setFeedbackOpen((event as CustomEvent<FeedbackContext>).detail)
    window.addEventListener('maple:feedback', onFeedback)
    return () => window.removeEventListener('maple:feedback', onFeedback)
  }, [])
  useEffect(() => {
    if (!ready) return
    let live = true
    const refresh = (): void => { void feedbackApi<{unread:number}>('/context').then(data => { if (live) setFeedbackUnread(data.unread) }).catch(() => { if (live) setFeedbackUnread(0) }) }
    refresh()
    window.addEventListener('maple:feedback-read', refresh)
    return () => { live = false; window.removeEventListener('maple:feedback-read', refresh) }
  }, [ready,user?.id,route,feedbackOpen])
  const [authOpen, setAuthOpen] = useState(false)
  const [authMode, setAuthMode] = useState<AuthMode>('login')
  const [oauthError, setOauthError] = useState<string | null>(null)
  const [announcementArmed, setAnnouncementArmed] = useState(false)
  const [introComplete, setIntroComplete] = useState(false)
  const [findAnimeSeed, setFindAnimeSeed] = useState<{ open?: boolean; watch?: WatchRequest | null } | null>(() => {
    const intent = readWatchIntent()
    return intent ? { watch: intent } : null
  })
  const findAnimeReadyRef = useRef(false)
  useEffect(() => {
    const onOpen = (): void => {
      if (findAnimeReadyRef.current) return
      if (!auth.user) {
        setAuthMode('login')
        setAuthOpen(true)
        return
      }
      setFindAnimeSeed(prev => ({ ...prev, open: true }))
    }
    const onWatch = (event: Event): void => {
      if (findAnimeReadyRef.current) return
      const detail = (event as CustomEvent<WatchRequest>).detail
      setFindAnimeSeed(prev => ({ ...prev, watch: detail }))
    }
    const onCancel = (): void => {
      if (!findAnimeReadyRef.current) setFindAnimeSeed(prev => prev ? { ...prev, watch: null } : null)
    }
    const onLeave = (): void => {
      if (!findAnimeReadyRef.current) setFindAnimeSeed(prev => prev ? { open: false, watch: null } : null)
    }
    window.addEventListener(OPEN_EVENT, onOpen)
    window.addEventListener(WATCH_EVENT, onWatch)
    window.addEventListener(CANCEL_WATCH_EVENT, onCancel)
    window.addEventListener('hashchange', onLeave)
    return () => {
      window.removeEventListener(OPEN_EVENT, onOpen)
      window.removeEventListener(WATCH_EVENT, onWatch)
      window.removeEventListener(CANCEL_WATCH_EVENT, onCancel)
      window.removeEventListener('hashchange', onLeave)
    }
  }, [])
  const wide = useIsWide()
  const dockBack = route === 'calendar' && !wide
  const sheetRef = useRef<HTMLElement>(null)
  const prepareCatalogBackToTop = useRef<(() => void) | null>(null)
  const backToTop = (): void => {
    // 全部番剧滚动途中会按实测行高补位，这会打断浏览器的平滑滚动
    const instant = route === 'catalog' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (route === 'catalog') prepareCatalogBackToTop.current?.()
    sheetRef.current?.focus({ preventScroll: true })
    window.scrollTo({ top: 0, behavior: instant ? 'instant' : 'smooth' })
  }

  useEffect(() => {
    captureInviteFromLocation()
    void auth.init()
  }, [])

  // 移动端弹窗遮罩之下是 .sheet 的滚动区（弹窗没走 portal，就嵌在里面）：
  // CSS 的 overflow:hidden/touch-action 挡不住 iOS Safari 对固定壳整页的橡皮筋回弹，
  // 弹窗开着时手动吞掉遮罩上的 touchmove，只放行弹窗自己（.dlg）内部的滚动。
  useEffect(() => {
    const handleTouchMove = (event: TouchEvent): void => {
      if (!document.querySelector('.dlg-backdrop')) return
      const target = event.target as HTMLElement | null
      if (target?.closest('.dlg')) return
      event.preventDefault()
    }
    document.addEventListener('touchmove', handleTouchMove, { passive: false })
    return () => document.removeEventListener('touchmove', handleTouchMove)
  }, [])

  useEffect(() => {
    if (!dailyReward.seq) return
    const points = auth.consumeDailyReward(dailyReward.seq)
    if (points > 0) toast(`今天的 ${points} 星光，我替你收好啦`)
  }, [dailyReward.seq])

  // 第三方登录失败回跳：服务端带回 ?oauth=failed（用户在 Google 页面主动取消时不带）。
  // 摘掉参数避免刷新重复触发，弹登录框说明原因。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const messages: Record<string, string> = {
      failed: 'Google 登录未完成，请重试',
      github_failed: 'GitHub 登录没接上，再试一次吧',
      github_email_required: '先去 GitHub 验证主邮箱，再回来找我吧',
      github_busy: '登录有些频繁，稍后再试吧',
      linuxdo_failed: 'LinuxDO 登录未完成，请重新授权',
      linuxdo_busy: 'LinuxDO 登录请求已被限流，请稍后再试',
      linuxdo_unavailable: 'LinuxDO 登录服务暂时不可用，请稍后再试',
      linuxdo_inactive: 'LinuxDO 账号未激活，暂时无法登录',
    }
    const message = messages[params.get('oauth') ?? '']
    if (!message) return
    params.delete('oauth')
    const qs = params.toString()
    window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash)
    setOauthError(message)
    setAuthMode('login')
    setAuthOpen(true)
  }, [])

  // 设置页要登录才有意义：先保留目标地址并弹登录，成功后直接落在原模块。
  useEffect(() => {
    if (ready && (route === 'settings' || route === 'rewards') && !user) {
      setAuthMode('login')
      setAuthOpen(true)
    }
  }, [ready, route, user])

  // 公告只属于本次开场的首页：开屏途中切到别页、或公告已出现后离开首页，都不在返回时补弹。
  useEffect(() => {
    if (route !== 'calendar') setAnnouncementArmed(false)
  }, [route])

  // hash 页面之间切换时浏览器不会主动回到页首，尤其从公开用户页进入设置时容易
  // 把标题留在视口上沿之外；每次功能页切换都从手帐页首开始。
  useEffect(() => {
    window.scrollTo(0, 0)
    sheetRef.current?.scrollTo({ top: 0, left: 0, behavior: 'auto' })
  }, [route])

  // 给全局手帐皮肤一个当前页标记：响应式细节（例如追番页的小屏紧凑模式）
  // 只落在对应页面，切换 hash 时同步更新。
  useEffect(() => {
    document.body.dataset.page = route
    return () => {
      if (document.body.dataset.page === route) delete document.body.dataset.page
    }
  }, [route])

  const go = (r: Route): void => navigate(r)
  const markIntroReady = useCallback(() => setIntroComplete(true), [])
  const closeAnnouncement = useCallback(() => setAnnouncementArmed(false), [])
  const announceAfterSplash = useCallback(() => {
    if (route === 'calendar') setAnnouncementArmed(true)
  }, [route])
  const openLogin = useCallback((): void => {
    setAuthMode('login')
    setAuthOpen(true)
  }, [])
  const sp = SPINE[route]

  return (
    <>
      <SketchSprite />
      <Splash art={splashArt} onComplete={announceAfterSplash} onReady={markIntroReady} />
      {announcementArmed && route === 'calendar' && (
        <Suspense fallback={null}>
          <AnnouncementModal active onClose={closeAnnouncement} />
        </Suspense>
      )}

      {/* 移动端顶栏（桌面隐藏） */}
      <header className="m-top">
        <a className="brand" href={ROUTE_HREF.calendar} style={{ fontSize: 18 }}>
          <img className="brand-logo" src={logoUrl} alt="" width={32} height={32} />
          番外小站
        </a>
        <span style={{ marginLeft: 'auto' }} />
        {AGENT_ENABLED && introComplete && (
          <button type="button" className="m-agent-btn" onClick={openAgent}>
            <span className="m-dir-avatar" aria-hidden="true" />
            问纱雾
          </button>
        )}
        {!ready ? null : user ? (
          <>
            <button
              ref={mUserBtn}
              type="button"
              className="m-user-btn"
              title={user.username}
              aria-label={feedbackUnread > 0 ? `${user.username}，${feedbackUnread} 条新消息` : user.username}
              aria-haspopup="menu"
              aria-expanded={mUserOpen}
              onClick={() => setMUserOpen((o) => !o)}
            >
              <span className="avatar-init" style={{ width: 30, height: 30, fontSize: 15 }}>
                {user.username.charAt(0).toUpperCase()}
              </span>
              {feedbackUnread > 0 && <span className="m-user-badge" aria-hidden="true">{feedbackUnread > 99 ? '99+' : feedbackUnread}</span>}
            </button>
            <Popover anchor={mUserBtn} open={mUserOpen} onClose={() => setMUserOpen(false)} align="end" className="m-user-pop" role="menu">
              <div className="m-user-name">{user.username}</div>
              <button type="button" role="menuitem" className="m-user-item" onClick={() => { setMUserOpen(false); go('settings') }}>
                设置
              </button>
              <button type="button" role="menuitem" className="m-user-item" onClick={() => { setMUserOpen(false); openFeedback() }}>
                反馈与建议{feedbackUnread > 0 && <span className="m-user-count">{feedbackUnread > 99 ? '99+' : feedbackUnread}</span>}
              </button>
              <button
                type="button"
                role="menuitem"
                className="m-user-item danger"
                onClick={() => {
                  setMUserOpen(false)
                  void auth.logout().then(() => {
                    toast('已退出登录，回来记得找我')
                    go('calendar')
                  })
                }}
              >
                退出登录
              </button>
            </Popover>
          </>
        ) : (
          <button className="btn btn-sm btn-primary" type="button" onClick={openLogin}>
            登录 / 注册
          </button>
        )}
      </header>

      <div className="shell">
        {/* 书脊（桌面侧栏） */}
        <aside className="spine">
          <span className={sp.tape} style={{ width: 88 }} />
          <div>
            <a className="brand" href={ROUTE_HREF.calendar}>
              <img className="brand-logo" src={logoUrl} alt="" width={32} height={32} />
              番外小站 <span className="sparkle">✦</span>
            </a>
            <div className="brand-sub"><a href="/about.html">功能介绍与桌面下载</a></div>
          </div>

          <button type="button" className="btn btn-sm btn-primary spine-find" onClick={openFindAnime}>
            <Ic name="search" cls="ic ic-sm" />
            找番
          </button>

          <nav className="idx-nav">
            <IdxLink route="calendar" active={route === 'calendar' || route === 'history'} icon="calendar">
              番剧周历
            </IdxLink>
            <IdxLink route="catalog" active={route === 'catalog'} icon="shelf">
              全部番剧
            </IdxLink>
            <IdxLink route="tracks" active={route === 'tracks'} icon="tracks">
              我的追番
            </IdxLink>
            {COMMUNITY_ENABLED && (
              <IdxLink route="community" active={route === 'community'} icon="user">
                同好手帐
              </IdxLink>
            )}
            {ORDER_JUDGE_ENABLED && (
              <IdxLink route="judge" active={route === 'judge'} icon="judge">
                接单评估
              </IdxLink>
            )}
            <IdxLink route="room" active={route === 'room'} icon="video">
              放映室
            </IdxLink>
            {REWARDS_ENABLED && (
              <IdxLink route="rewards" active={route === 'rewards'} icon="gift">
                放映福利
              </IdxLink>
            )}
            <IdxLink route="settings" active={route === 'settings'} icon="settings">
              设置
            </IdxLink>
          </nav>

          <div className="spine-deco">
            <span className="kira">{sp.kira}</span>
            <span className={`stamp ${sp.stampCls}`}>{sp.stamp}</span>
            <span className="sparkle s2">✦</span>
          </div>

          <div className="spine-foot">
            <button type="button" className="btn btn-sm w100 feedback-entry" onClick={() => openFeedback()}>反馈与建议{feedbackUnread>0&&<span className="feedback-unread">有新消息</span>}</button>
            {ready && user ? (
              <>
                <div className="spine-user">
                  <span className="avatar-init" style={{ width: 34, height: 34, fontSize: 17 }} aria-hidden="true">
                    {user.username.charAt(0).toUpperCase()}
                  </span>
                  <div>
                    <b>{user.username}</b>
                    <span className="faint">{user.email ?? '已登录'}</span>
                  </div>
                </div>
                <div className="spine-acts">
                  {/* 设置入口只在上方索引贴留一个，底部不重复 */}
                  <button
                    className="btn btn-sm btn-danger w100"
                    type="button"
                    onClick={() => {
                      void auth.logout().then(() => {
                        toast('已退出登录，回来记得找我')
                        go('calendar')
                      })
                    }}
                  >
                    <Ic name="logout" cls="ic ic-sm" />
                    退出登录
                  </button>
                </div>
              </>
            ) : ready ? (
              <button className="btn btn-primary" type="button" onClick={openLogin}>
                登录 / 注册
              </button>
            ) : null}
          </div>
        </aside>

        {/* 内页 */}
        <main ref={sheetRef} className="sheet" tabIndex={-1}>
          <div className="sheet-wrap">
            <NagBar onGoSettings={() => go('settings')} />
            <Suspense fallback={<div role="status">加载中…</div>}>
              {route === 'feedback' ? <FeedbackPanel key={user?.id ?? 'guest'} /> : route === 'settings'
                ? <SettingsPage />
                : route === 'tracks'
                  ? <TracksPage key={user?.id ?? 'guest'} navigation={tracksNavigation} />
                  : route === 'catalog'
                    ? <CatalogPage key={`${user?.id ?? 'guest'}:${user?.admin === true}:${user?.restrictedCatalog === true}`} prepareBackToTop={prepareCatalogBackToTop} />
                  : route === 'history'
                    ? <CalendarHistoryPage />
                  : COMMUNITY_ENABLED && route === 'community'
                    ? <CommunityPage />
                  : ORDER_JUDGE_ENABLED && route === 'judge'
                    ? <OrderJudgePage key={user?.id ?? 'guest'} onLogin={openLogin} />
                  : route === 'room'
                    ? <RoomPage />
                  : REWARDS_ENABLED && route === 'rewards'
                    ? <RewardsPage />
                    : <CalendarPage onBackToTop={backToTop} />}
            </Suspense>
          </div>
        </main>
      </div>

      <div className="page-fabs">
        {!dockBack && <BackToTop onClick={backToTop} />}
        {FIND_FAB_ROUTES.has(route) && (
          <button type="button" className="m-find-fab" onClick={openFindAnime} aria-label="找番" title="找番">
            <Ic name="search" cls="ic" />
          </button>
        )}
      </div>
      {/* 移动端底部书签条 + 目录（桌面隐藏）：设计稿 docs/design-mockups/移动端导航-目录书签.html */}
      <MobileDirectory route={route} feedbackUnread={feedbackUnread} onBack={dockBack ? backToTop : undefined} />
      {findAnimeSeed && (
        <Suspense fallback={null}>
          <FindAnime
            onLogin={openLogin}
            initialOpen={findAnimeSeed.open}
            initialWatch={findAnimeSeed.watch}
            onReady={() => { findAnimeReadyRef.current = true }}
          />
        </Suspense>
      )}

      {authOpen && (
        <Suspense fallback={null}>
          <AuthModal
            open={authOpen}
            mode={authMode}
            onMode={setAuthMode}
            presetError={oauthError}
            onClose={() => {
              setAuthOpen(false)
              setOauthError(null)
              if (!auth.user) cancelWatchLogin()
              if ((route === 'settings' || route === 'rewards') && !auth.user) navigate('calendar')
            }}
          />
        </Suspense>
      )}
      {resetToken && (
        <Suspense fallback={null}>
          <ResetPasswordDialog
            token={resetToken}
            onClose={() => setResetToken('')}
            onDone={() => { setResetToken(''); openLogin() }}
          />
        </Suspense>
      )}
      {AGENT_ENABLED && (
        <Suspense fallback={null}>
          <AgentEntry enabled={introComplete} userId={ready ? user?.id ?? null : undefined} onLogin={openLogin} />
        </Suspense>
      )}
      {feedbackOpen && (
        <Suspense fallback={
          <div className="dlg-backdrop open">
            <div className="dlg">
              <span role="status">正在加载反馈与建议…</span>
              <button type="button" className="btn btn-sm" onClick={() => setFeedbackOpen(null)}>取消</button>
            </div>
          </div>
        }>
          <FeedbackPanel key={user?.id ?? 'guest'} context={feedbackOpen} dialog onClose={() => setFeedbackOpen(null)} />
        </Suspense>
      )}
      <ToastRoot />
    </>
  )
}

function BackToTop({ onClick }: { onClick: () => void }): JSX.Element | null {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const update = (): void => setVisible(window.scrollY >= window.innerHeight)
    update()
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [])
  return visible ? (
    <button type="button" className="back-to-top" aria-label="回到顶部" onClick={onClick}>
      <Ic name="arrow-up-to-line" />
    </button>
  ) : null
}

function IdxLink({
  route,
  active,
  icon,
  children,
}: {
  route: Route
  active: boolean
  icon: SketchIconName
  children: React.ReactNode
}): JSX.Element {
  return (
    <a className={`idx-a${active ? ' on' : ''}`} href={ROUTE_HREF[route]}>
      <Ic name={icon} />
      {children}
    </a>
  )
}

const DIRECTORY: { route: Route; icon: SketchIconName; label: string }[] = [
  { route: 'calendar', icon: 'calendar', label: '番剧周历' },
  { route: 'catalog', icon: 'shelf', label: '全部番剧' },
  { route: 'tracks', icon: 'tracks', label: '我的追番' },
  ...(COMMUNITY_ENABLED ? [{ route: 'community' as const, icon: 'user' as const, label: '同好手帐' }] : []),
  ...(ORDER_JUDGE_ENABLED ? [{ route: 'judge' as const, icon: 'judge' as const, label: '接单评估' }] : []),
  { route: 'room', icon: 'video', label: '放映室' },
  ...(REWARDS_ENABLED ? [{ route: 'rewards' as const, icon: 'gift' as const, label: '放映福利' }] : []),
  { route: 'settings', icon: 'settings', label: '设置' },
]

// 设计稿里浮钮只出现在列表类页面；播放、设置这类页面不挡内容
const FIND_FAB_ROUTES = new Set<Route>(['catalog', 'history', 'tracks', ...(COMMUNITY_ENABLED ? ['community' as const] : [])])

// 入口都同样重要，不分主次：底部只留「现在在哪」，点开是全部入口一样大的目录
function MobileDirectory({ route, feedbackUnread, onBack }: { route: Route; feedbackUnread: number; onBack?: () => void }): JSX.Element {
  const [open, setOpen] = useState(false)
  const current = route === 'history' ? 'calendar' : route
  const here = DIRECTORY.find((d) => d.route === current) ?? (route === 'feedback' ? { route, icon: 'mail' as const, label: '反馈与建议' } : DIRECTORY[0])
  useEffect(() => setOpen(false), [route])
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])
  return (
    <div className="m-dir">
      {open && <div className="m-dir-mask" onClick={() => setOpen(false)} />}
      {open && (
        <nav className="m-dir-sheet" aria-label="目录">
          <div className="m-dir-head">
            <img src="/assets/sagiri-avatar.webp" alt="" />
            <span>哥哥要去哪里？</span>
          </div>
          <div className="m-dir-grid">
            {DIRECTORY.map((d) => (
              <a key={d.route} className={`m-dir-it${d.route === current ? ' on' : ''}`} href={ROUTE_HREF[d.route]} onClick={() => setOpen(false)}>
                <Ic name={d.icon} />
                {d.label}
              </a>
            ))}
            {AGENT_ENABLED && (
              <button type="button" className="m-dir-it" onClick={() => { setOpen(false); openAgent() }}>
                <span className="m-dir-avatar" aria-hidden="true" />
                纱雾助手
              </button>
            )}
            <button type="button" className="m-dir-it" onClick={() => { setOpen(false); openFeedback() }}>
              <Ic name="mail" />
              反馈与建议
              {feedbackUnread > 0 && <span className="m-dir-dot" />}
            </button>
          </div>
          <div className="m-dir-foot"><a href="/about.html">功能介绍与桌面下载</a></div>
        </nav>
      )}
      <div className={`m-bm${open ? ' open' : ''}`}>
        <button type="button" className="m-bm-cur" onClick={() => setOpen((o) => !o)}>
          <Ic name={here.icon} />
          {here.label}
        </button>
        {!open && (route === 'calendar' ? (
          <button type="button" className="m-bm-find" onClick={openFindAnime}>
            <Ic name="search" />找番
          </button>
        ) : (
          <span className="m-bm-dots" aria-hidden="true">
            {DIRECTORY.map((d) => <i key={d.route} className={d.route === current ? 'on' : undefined} />)}
          </span>
        ))}
        {onBack && !open && <span className="m-bm-back"><BackToTop onClick={onBack} /></span>}
        <button type="button" className="m-bm-open" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Ic name={open ? 'x' : 'folder'} />
          {open ? '合上' : '目录'}
        </button>
      </div>
    </div>
  )
}
