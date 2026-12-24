import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// 字体：正文走系统中日韩栈、标题/数字用手写体 Yusei Magic（woff2 在 src/assets/fonts，
// 由 sketch-tokens.css 的 @font-face 引入并经 Vite 打包）。不再引入 Inter / Space Grotesk。
import App from './App'
import { COMMUNITY_ENABLED, ORDER_JUDGE_ENABLED } from './router'
import { registerCoverCacheWorker } from './coverCache'
import { cleanupExpiredEpisodes } from './mediaCache'
import './index.css'
import { cachedSplashArt } from './splash-art'
import { installIosKeyboardFocus } from './iosKeyboardFocus'
import { prefetchCalendar } from './api'

installIosKeyboardFocus()

type CaptureRecoverableError = (error: unknown, componentStack?: string) => void

// 监控属于旁路能力，首屏渲染先完成。移动 Safari 恢复长期挂起的标签页时，动态分片可能
// 迟迟不返回；先挂载 React，应用仍能打开，监控分片回来后再接收可恢复错误。
const monitoringReady: Promise<CaptureRecoverableError | undefined> = import.meta.env.VITE_SENTRY_DSN?.trim()
  ? import('./monitoring')
      .then((monitoring) => {
        monitoring.initBrowserMonitoring()
        return monitoring.captureRecoverableReactError
      })
      .catch((error: unknown) => {
        // 监控脚本加载失败不影响产品本身启动；此时还没有可用的上报通道，留在控制台即可。
        console.error('[monitoring] browser initialization failed', error)
        return undefined
      })
  : Promise.resolve(undefined)

// 发给客户的确认页：不是这个站的用户，不启动 App、追番缓存和开屏
const scopeToken = /^#\/scope\/([\w-]+)/.exec(window.location.hash)?.[1]

if (scopeToken && ORDER_JUDGE_ENABLED) {
  const root = createRoot(document.getElementById('root')!)
  root.render(<div role="status">加载中…</div>)
  const scopePage = import('./orderJudge/ScopePage')
  void scopePage.then(
    ({ ScopePage }) => root.render(<StrictMode><ScopePage token={scopeToken} /></StrictMode>),
    (error: unknown) => {
      console.error('[scope] 确认页加载失败', error)
      root.render(<div role="alert">确认页加载失败，请刷新页面</div>)
    },
  )
}
else {
  const landingCalendar = (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/')
    && (!COMMUNITY_ENABLED || (window.location.pathname !== '/u' && !window.location.pathname.startsWith('/u/')))
  if (landingCalendar) prefetchCalendar()
  void cachedSplashArt().then((splashArt) => {
  registerCoverCacheWorker()
  // 过期清理不挡首屏；神回要查追番数据，登录态这时候一般已经在了。
  setTimeout(() => {
    cleanupExpiredEpisodes().catch((err: unknown) => console.error('[media-cache] 过期清理失败', err))
  }, 5000)
  createRoot(document.getElementById('root')!, {
    onRecoverableError: import.meta.env.VITE_SENTRY_DSN?.trim()
      ? (error, info) => {
          void monitoringReady.then((capture) => capture?.(error, info.componentStack ?? undefined))
        }
      : undefined,
  }).render(
    <StrictMode>
      <App splashArt={splashArt} />
    </StrictMode>,
  )

})
}

