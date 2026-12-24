import { app, BrowserWindow, ipcMain, protocol } from 'electron';
import * as fs from 'fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';

import { SetupService } from './services/setup.service';
import { WebInstallationService } from './services/webInstallation.service';
import { DubbingService, type TranscribeMediaRequest } from './services/dubbing.service';
import { MangaService } from './services/manga.service';
import { SeriesBrainService } from './services/series-brain.service';
import { McpServerService } from './services/mcp-server.service';
import { usageLedger } from './services/usage-ledger.service';
import { llmTraceService } from './services/llm-trace.service';

let mcpServerService: McpServerService | null = null;

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'dubai-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true
    }
  }
]);

const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf'
};

function registerMediaProtocol(): void {
  protocol.handle('dubai-media', (request) => {
    try {
      const reqUrl = new URL(request.url);
      const filePath = reqUrl.searchParams.get('path');
      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('Media file not found', { status: 404 });
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_BY_EXT[ext];
      if (!contentType) {
        return new Response('Unsupported media type', { status: 403 });
      }

      const stat = fs.statSync(filePath);
      const fileSize = stat.size;
      const rangeHeader = request.headers.get('range');

      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
        const start = match && match[1] ? Number(match[1]) : 0;
        const end = match && match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
        if (start >= fileSize || end < start) {
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` }
          });
        }

        const chunkSize = end - start + 1;
        const stream = fs.createReadStream(filePath, { start, end });
        const webStream = Readable.toWeb(stream) as ReadableStream;
        return new Response(webStream, {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(chunkSize),
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes'
          }
        });
      }

      const stream = fs.createReadStream(filePath);
      const webStream = Readable.toWeb(stream) as ReadableStream;
      return new Response(webStream, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(fileSize),
          'Accept-Ranges': 'bytes'
        }
      });
    } catch {
      return new Response('Failed to stream media', { status: 500 });
    }
  });
}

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
  });

  const setupService = new SetupService();
  ipcMain.handle('setup:openrouter-stt-models', (_event, forceRefresh?: boolean) =>
    setupService.getOpenRouterSttModels(Boolean(forceRefresh))
  );
  win.once('closed', () => ipcMain.removeHandler('setup:openrouter-stt-models'));
  usageLedger.attachWebContents(win.webContents);
  llmTraceService.attachWebContents(win.webContents);
  const webInstallationService = new WebInstallationService(win.webContents);
  const seriesBrainService = new SeriesBrainService(win.webContents);
  const dubbingService = new DubbingService(win.webContents, seriesBrainService);
  ipcMain.handle('dubbing:transcribe-media', (_event, req: TranscribeMediaRequest) =>
    dubbingService.transcribeMediaToSubtitles(req)
  );
  win.once('closed', () => ipcMain.removeHandler('dubbing:transcribe-media'));
  const mangaService = new MangaService(win.webContents, seriesBrainService);
  mcpServerService = new McpServerService(
    win.webContents,
    dubbingService,
    seriesBrainService,
    mangaService
  );

  win.setMenuBarVisibility(false);

  win.webContents.session.on('will-download', (event, item, webContents) =>
    webInstallationService.downloadEventListener(event, item, webContents)
  );

  if (app.isPackaged) {
    win.loadFile(path.join(__dirname, '../dub-ai/browser/index.html'));
  } else {
    win.loadURL('http://localhost:4200/');
  }
}

app.whenReady().then(() => {
  registerMediaProtocol();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  void mcpServerService?.stop();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
