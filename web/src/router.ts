// 极简 hash 路由 —— 网页版只有少量固定页面，为此引 react-router 不划算（YAGNI），
// 但也不能只用 state：那样地址栏不变，设置页刷新就回周历、也收藏不了。hash 路由 20 行拿到真实 URL。
import { useEffect, useState } from 'react'

// 放映福利、同好手帐、接单评估、纱雾助手：暂不对生产开放，只在开发环境露出，生产构建里入口和对应路由都不可达。
export const REWARDS_ENABLED = import.meta.env?.DEV ?? false
export const COMMUNITY_ENABLED = Boolean(import.meta.env?.DEV || import.meta.env?.VITE_COMMUNITY_ENABLED === '1')
export const ORDER_JUDGE_ENABLED = Boolean(import.meta.env?.DEV || import.meta.env?.VITE_ORDER_JUDGE_ENABLED === '1')
export const AGENT_ENABLED = Boolean(import.meta.env?.DEV || import.meta.env?.VITE_AGENT_ENABLED === '1')

export type Route = 'calendar' | 'catalog' | 'history' | 'settings' | 'tracks' | 'rewards' | 'community' | 'feedback' | 'judge' | 'room'

function parse(): Route {
  const h = window.location.hash.replace(/^#\/?/, '')
  // 旧书签：本地缓存曾经是设置里的一个口袋
  if (h === 'room' || h === 'settings/cache') return 'room'
  if (h === 'settings' || h.startsWith('settings/')) return 'settings'
  if (h === 'feedback' || h.startsWith('feedback?')) return 'feedback'
  if (h === 'rewards' && REWARDS_ENABLED) return 'rewards'
  if ((h === 'community' || h.startsWith('community/')) && COMMUNITY_ENABLED) return 'community'
  // hash 是站内页面的明确选择，必须先于 `/u/:username` 的 pathname 判断。
  // 否则 `/u/foo#/tracks` 会被误判成公开用户页。
  if (h === 'tracks') return 'tracks'
  if (h === 'anime' || h.startsWith('anime?')) return 'catalog'
  if (h === 'judge' && ORDER_JUDGE_ENABLED) return 'judge'
  if (h === 'history' || h.startsWith('history?')) return 'history'
  if ((window.location.pathname === '/u' || window.location.pathname.startsWith('/u/')) && COMMUNITY_ENABLED) return 'community'
  return 'calendar'
}

export function navigate(r: Route, query = ''): void {
  // 从 `/u/:username` 切回站内功能时，同时回到根路径；只改 hash 会把公开用户路径
  // 留在地址栏，随后 `#/` 又会被识别成该用户页。
  const hash = (r === 'calendar' ? '#/' : r === 'catalog' ? '#/anime' : `#/${r}`) + (query ? `?${query}` : '')
  const onPublicProfilePath = window.location.pathname === '/u' || window.location.pathname.startsWith('/u/')
  if (onPublicProfilePath) {
    window.history.pushState(null, '', `/${hash}`)
    window.dispatchEvent(new PopStateEvent('popstate'))
    return
  }
  if (window.location.hash === hash) {
    window.dispatchEvent(new PopStateEvent('popstate'))
    return
  }
  window.location.hash = hash
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(parse)
  useEffect(() => {
    const onHash = (): void => setRoute(parse())
    window.addEventListener('hashchange', onHash)
    window.addEventListener('popstate', onHash)
    return () => {
      window.removeEventListener('hashchange', onHash)
      window.removeEventListener('popstate', onHash)
    }
  }, [])
  return route
}
