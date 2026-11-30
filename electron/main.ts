import { app, BrowserWindow } from 'electron';
const path = require('node:path')

import { SetupService } from './services/setup.service';
import { WebInstallationService } from './services/webInstallation.service';
import { ConfigService } from './services/config.service';



function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#0b0f19',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs')
    }
  })

  const setupService = new SetupService();
  const webInstallationService = new WebInstallationService(win.webContents);

  win.setMenuBarVisibility(false)

  //win.webContents.openDevTools()

  //ConfigService.clear()

  win.webContents.session.on('will-download', (event, item, webContents) => webInstallationService.downloadEventListener(event, item, webContents));

  if (app.isPackaged) {
    win.loadFile(path.join(__dirname, '../dub-ai/browser/index.html'));
  } else {
    win.loadURL('http://localhost:4200/');
  }

}

app.whenReady().then(() => {
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
