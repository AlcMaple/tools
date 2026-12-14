import { HashRouter, Routes, Route, useLocation } from 'react-router-dom'
import { useEffect } from 'react'
import Sidebar from './components/Sidebar'
import SearchDownload from './pages/SearchDownload'
import DownloadQueue from './pages/DownloadQueue'
import AnimeInfo from './pages/AnimeInfo'
import MyAnime from './pages/MyAnime'
import AnimeCalendar from './pages/AnimeCalendar'
import AnimeCalendarScreenshot from './pages/AnimeCalendarScreenshot'
import Settings from './pages/Settings'
import LocalLibrary from './pages/LocalLibrary'
import FileExplorer from './pages/FileExplorer'
import HomeworkLookup from './pages/HomeworkLookup'
import MiaoyuLibrary from './pages/MiaoyuLibrary'
import OrderJudge from './pages/OrderJudge'
import OnlinePlayer from './pages/OnlinePlayer'
import UpdateBanner from './components/UpdateBanner'
import EditContextMenu from './components/EditContextMenu'
import { downloadStore } from './stores/downloadStore'
import { updateStore } from './stores/updateStore'
import { desktopLibraryStore, useDesktopLibraryStatus } from './stores/desktopLibraryStore'
import { DesktopLibraryStatus } from './components/DesktopLibraryStatus'

function DownloadProgressListener(): null {
  useEffect(() => {
    downloadStore.init()
    const unlisten = window.downloadApi.onProgress((taskId, event) => {
      downloadStore.handleProgressEvent(taskId, event)
    })
    return unlisten
  }, [])
  return null
}

function UpdaterListener(): null {
  useEffect(() => {
    updateStore.init()
  }, [])
  return null
}

/**
 * 设置是「全屏路由」—— 它用自己的分类导航替代全局侧栏,所以在这个路由下要把侧栏
 * (以及它占的左边距)一起隐藏。
 */
function Shell(): JSX.Element {
  const location = useLocation()
  const library = useDesktopLibraryStatus()
  const viewingLibrary = ['/my-anime', '/calendar', '/anime-info', '/homework', '/miaoyu'].includes(location.pathname)
  useEffect(desktopLibraryStore.start, [])
  useEffect(() => desktopLibraryStore.monitor(viewingLibrary), [viewingLibrary])
  // /settings 渲染自己的分类 rail;/play 是沉浸式播放页 —— 两者都不要全局侧边栏
  const isFullscreen =
    location.pathname.startsWith('/settings') || location.pathname.startsWith('/play')

  return (
    <div className="h-screen overflow-hidden bg-background text-on-surface font-body">
      {!isFullscreen && <Sidebar />}
      <div
        id="page-scroll"
        className={`h-full overflow-y-auto custom-scrollbar ${isFullscreen ? '' : 'ml-0 md:ml-16 lg:ml-64'}`}
      >
        {viewingLibrary && library.scope === 'starting' ? (
          <div className="px-8 pt-20"><DesktopLibraryStatus /></div>
        ) : <Routes key={library.scope}>
          <Route path="/" element={<LocalLibrary />} />
          <Route path="/search" element={<SearchDownload />} />
          <Route path="/queue" element={<DownloadQueue />} />
          <Route path="/anime-info" element={<AnimeInfo />} />
          <Route path="/my-anime" element={<MyAnime />} />
          <Route path="/calendar" element={<AnimeCalendar />} />
          <Route path="/file-explorer" element={<FileExplorer />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/homework" element={<HomeworkLookup />} />
          <Route path="/miaoyu" element={<MiaoyuLibrary />} />
          <Route path="/order-judge" element={<OrderJudge />} />
          {/* 在线观看播放页,无侧边栏入口 —— 只从追番卡片「播放」按钮进入 */}
          <Route path="/play" element={<OnlinePlayer />} />
        </Routes>}
      </div>
      {/* UpdateBanner 用 fixed 定位悬浮在 TopBar 下方居中，不参与 page-scroll
         的文档流，所以不会把任何页面内容推下去。挂在 Shell 顶层而不是
         scroll 容器内，这样 z-index 能稳定盖住所有页面的 sticky bar。 */}
      <UpdateBanner />
      {/* 全局右键编辑菜单(剪切/复制/粘贴/全选)。挂在 Shell 顶层,覆盖所有路由;
         页面内的局部右键菜单(文件 / 备注)已 preventDefault,会自动让位。 */}
      <EditContextMenu />
    </div>
  )
}

/**
 * Screenshot 模式：主进程开隐藏 BrowserWindow 时附带 `?screenshot=calendar`
 * query 参数。这里在最早一刻识别这个参数并整体走极简渲染路径 —— 不挂
 * HashRouter、不挂 Sidebar、不挂 download progress 监听，只渲染一个无 chrome
 * 的周历视图，等图片加载完后上报 scrollHeight 让主进程 capturePage。
 */
function App(): JSX.Element {
  const isCalendarScreenshot =
    new URLSearchParams(window.location.search).get('screenshot') === 'calendar'

  if (isCalendarScreenshot) {
    return <AnimeCalendarScreenshot />
  }

  return (
    <HashRouter>
      <DownloadProgressListener />
      <UpdaterListener />
      <Shell />
    </HashRouter>
  )
}

export default App
