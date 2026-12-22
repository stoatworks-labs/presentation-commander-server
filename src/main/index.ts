import { app, shell, BrowserWindow, ipcMain } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { ndiMatrix } from './services/ndiMatrix'
import { startAutomationApi, stopAutomationApi } from './services/automationApi'
import { startClientHub, stopClientHub } from './services/clientHub'
import { ndiDiscovery } from './services/ndiDiscovery'
import { ndiPreviewService } from './services/ndiPreview'
import { ndiOutputSenderService } from './services/ndiOutputSender'
import type { AutomationCommand, NewSourceInput, Source, SceneLayer } from '../shared/types'
import { collectDiagnostics, init as initDiag, say } from './diag/index.js'
import { installElectronDiagnostics } from './diag/electron.js'
import { localNetworkState } from './local-network'
import { checkPermissionsAtLaunch } from './permissions'

// Before anything that can fail, so a failure during startup is logged and
// captured like any other. An Electron app is several processes, so the
// renderer and GPU hooks go in too - neither raises anything the main
// process's uncaughtException handler can see.
initDiag({
  app: 'presentation-commander-server',
  envPrefix: 'PC_SERVER',
  // From package.json via electron-builder, so it cannot drift from the
  // release the way a hand-maintained literal did (every build from
  // 1.0.0 onward logged that version regardless of the real one).
  version: app.getVersion(),
  cwd: app_diag_cwd()
})
installElectronDiagnostics()

if (process.argv.includes('--collect-diagnostics')) {
  // stdout, so it can be used in a script; logging went to stderr.
  say.info(collectDiagnostics())
  app.exit(0)
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1600,
    height: 960,
    minWidth: 1100,
    minHeight: 680,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#15161a',
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
    checkPermissionsAtLaunch([
      {
        kind: 'local-network',
        why: 'Without it, this app cannot find NDI sources, receive them or send its own NDI output.',
        probe: localNetworkState
      }
    ])
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  ndiMatrix.on('state-changed', (state) => {
    mainWindow.webContents.send('matrix:state-changed', state)
  })

  ndiDiscovery.on('changed', (sources) => {
    mainWindow.webContents.send('discovery:changed', sources)
  })

  ndiPreviewService.on('frame', (sourceId, frame) => {
    mainWindow.webContents.send('ndi-preview:frame', sourceId, frame)
  })
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.presentationcommander.server')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  ipcMain.handle('matrix:get-state', () => ndiMatrix.getState())
  ipcMain.handle('matrix:route', (_e, outputId: string, sourceId: string | null) =>
    ndiMatrix.route(outputId, sourceId)
  )
  ipcMain.handle('automation:execute', (_e, command: AutomationCommand) =>
    ndiMatrix.executeCommand(command)
  )

  ipcMain.handle('sources:add', (_e, input: NewSourceInput) => ndiMatrix.addSource(input))
  ipcMain.handle('sources:update', (_e, id: string, patch: Partial<Omit<Source, 'kind' | 'id'>>) =>
    ndiMatrix.updateSource(id, patch)
  )
  ipcMain.handle('sources:remove', (_e, id: string) => ndiMatrix.removeSource(id))

  ipcMain.handle('scenes:add', (_e, name: string) => ndiMatrix.addScene(name))
  ipcMain.handle('scenes:rename', (_e, id: string, name: string) => ndiMatrix.renameScene(id, name))
  ipcMain.handle('scenes:remove', (_e, id: string) => ndiMatrix.removeScene(id))
  ipcMain.handle('scenes:layer:add', (_e, sceneId: string, sourceId: string) =>
    ndiMatrix.addLayer(sceneId, sourceId)
  )
  ipcMain.handle(
    'scenes:layer:update',
    (_e, sceneId: string, layerId: string, patch: Partial<Omit<SceneLayer, 'id' | 'sourceId'>>) =>
      ndiMatrix.updateLayer(sceneId, layerId, patch)
  )
  ipcMain.handle('scenes:layer:front', (_e, sceneId: string, layerId: string) =>
    ndiMatrix.bringLayerToFront(sceneId, layerId)
  )
  ipcMain.handle('scenes:layer:remove', (_e, sceneId: string, layerId: string) =>
    ndiMatrix.removeLayer(sceneId, layerId)
  )

  ipcMain.handle('discovery:get-sources', () => ndiDiscovery.list())

  ipcMain.handle('ndi-preview:start', (_e, sourceId: string, host: string, port: number) =>
    ndiPreviewService.start(sourceId, `${host}:${port}`)
  )
  ipcMain.handle('ndi-preview:stop', (_e, sourceId: string) => ndiPreviewService.stop(sourceId))

  ipcMain.handle('ndi-output:toggle', (_e, name: string) => {
    if (ndiOutputSenderService.isActive()) {
      ndiOutputSenderService.stop()
    } else {
      ndiOutputSenderService.start(name)
    }
    return ndiOutputSenderService.isActive()
  })
  ipcMain.handle('ndi-output:is-active', () => ndiOutputSenderService.isActive())
  ipcMain.handle('ndi-output:push-frame', (_e, data: Uint8Array, width: number, height: number) => {
    ndiOutputSenderService.sendFrame(
      Buffer.from(data.buffer, data.byteOffset, data.byteLength),
      width,
      height
    )
  })

  startAutomationApi()
  startClientHub()
  ndiDiscovery.start()

  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  stopAutomationApi()
  stopClientHub()
  ndiDiscovery.stop()
  ndiPreviewService.stopAll()
  ndiOutputSenderService.stop()
  if (process.platform !== 'darwin') {
    app.quit()
  }
})


/** Repo root when running from source; irrelevant once packaged, where
 *  there is no .git and the git revision reads as 'unknown'. */
function app_diag_cwd(): string {
  return join(__dirname, '../../..')
}
