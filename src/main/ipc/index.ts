import { registerBgmIpc } from './bgm'
import { registerXifanIpc } from './xifan'
import { registerGirigiriIpc } from './girigiri'
import { registerAowuIpc } from './aowu'
import { registerLibraryIpc } from './library'
import { registerSystemIpc } from './system'
import { registerFileExplorerIpc } from './fileExplorer'
import { registerWebDavIpc } from './webdav'
import { registerMailIpc } from './mail'
import { registerMiaoyuIpc } from './miaoyu'
import { registerOrderJudgeIpc } from './orderJudge'
import { registerBiliIpc } from './bili'
import { registerWebAccountIpc } from './webAccount'
import { registerDesktopLibraryIpc } from './desktopLibrary'
import { registerLogIpc } from '../shared/logger'

export function registerAllIpc(): void {
  registerLogIpc()
  registerBgmIpc()
  registerXifanIpc()
  registerGirigiriIpc()
  registerAowuIpc()
  registerLibraryIpc()
  registerSystemIpc()
  registerFileExplorerIpc()
  registerWebDavIpc()
  registerMailIpc()
  registerMiaoyuIpc()
  registerOrderJudgeIpc()
  registerBiliIpc()
  registerWebAccountIpc()
  registerDesktopLibraryIpc()
}

export { getMinimizeOnClose } from './system'
