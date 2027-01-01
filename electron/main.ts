import { app, BrowserWindow, ipcMain, protocol } from 'electron';
import * as fs from 'fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';

import { SetupService } from './services/setup.service';
import { dependencySnapshot, subscribeDependencyProgress } from './services/dependency-progress';
import { WebInstallationService } from './services/webInstallation.service';
import {
  DubbingService, type PipelineFeedbackInput, type SeriesNoteDecision,
  type StartUnifiedPipelineRequest, type TranscribeMediaRequest
} from './services/dubbing.service';
import { MangaService } from './services/manga.service';
import { SeriesBrainService } from './services/series-brain.service';
import { McpServerService } from './services/mcp-server.service';
import { usageLedger } from './services/usage-ledger.service';
import { llmTraceService } from './services/llm-trace.service';
import { formatUserFacingError } from '../shared/error-format';

process.on('uncaughtException', (error, origin) => {
  console.error(`[Main] Uncaught exception (${origin})`, error);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Main] Unhandled promise rejection', reason);
});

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
  protocol.handle('dubai-media', async (request) => {
    let requestedPath: string | null = null;
    try {
      const reqUrl = new URL(request.url);
      const filePath = reqUrl.searchParams.get('path');
      requestedPath = filePath;
      if (!filePath) {
        return new Response('Media file not found', { status: 404 });
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_BY_EXT[ext];
      if (!contentType) {
        return new Response('Unsupported media type', { status: 403 });
      }

      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) return new Response('Media file not found', { status: 404 });
      const fileSize = stat.size;
      const rangeHeader = request.headers.get('range');
      // Web Audio silences cross-origin media without CORS, including byte-range responses.
      const origin = request.headers.get('origin');
      const audioHeaders: Record<string, string> = {};
      if (contentType.startsWith('audio/') && origin &&
          (app.isPackaged ? origin === 'file://' || origin === 'null' : origin === 'http://localhost:4200')) {
        audioHeaders['Access-Control-Allow-Origin'] = origin;
      }
      const openStream = async (range?: { start: number; end: number }): Promise<ReadableStream> => {
        const file = await fs.promises.open(filePath, 'r');
        const stream = file.createReadStream(range);
        stream.on('error', (error: NodeJS.ErrnoException) => {
          if (error?.code === 'ABORT_ERR' || error?.code === 'ERR_STREAM_PREMATURE_CLOSE' || error?.name === 'AbortError') {
            return;
          }
          console.error('[Main] Media stream failed', { filePath, range, error });
        });
        return Readable.toWeb(stream) as ReadableStream;
      };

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
        const webStream = await openStream({ start, end });
        return new Response(webStream, {
          status: 206,
          headers: {
            ...audioHeaders,
            'Content-Type': contentType,
            'Content-Length': String(chunkSize),
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes'
          }
        });
      }

      const webStream = await openStream();
      return new Response(webStream, {
        status: 200,
        headers: {
          ...audioHeaders,
          'Content-Type': contentType,
          'Content-Length': String(fileSize),
          'Accept-Ranges': 'bytes'
        }
      });
    } catch (error) {
      console.error('[Main] Could not open media', { filePath: requestedPath, error });
      const { code, message } = formatUserFacingError(error);
      const status = code === 'ENOENT' ? 404 : code === 'EACCES' || code === 'EPERM' ? 403 : 500;
      return new Response(message, { status });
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
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('[Main] Renderer process exited', { windowId: win.id, ...details });
  });

  const setupService = new SetupService();
  ipcMain.handle('setup:progress-snapshot', () => dependencySnapshot());
  const stopProgress = subscribeDependencyProgress(event => {
    if (!win.webContents.isDestroyed()) win.webContents.send('setup:progress', event);
  });
  win.once('closed', () => {
    stopProgress();
    ipcMain.removeHandler('setup:progress-snapshot');
  });
  ipcMain.handle('setup:openrouter-stt-models', (_event, forceRefresh?: boolean) =>
    setupService.getOpenRouterSttModels(Boolean(forceRefresh))
  );
  win.once('closed', () => ipcMain.removeHandler('setup:openrouter-stt-models'));
  ipcMain.handle('setup:openrouter-decision-models', (_event, forceRefresh?: boolean) =>
    setupService.getOpenRouterDecisionModels(Boolean(forceRefresh))
  );
  win.once('closed', () => ipcMain.removeHandler('setup:openrouter-decision-models'));
  usageLedger.attachWebContents(win.webContents);
  llmTraceService.attachWebContents(win.webContents);
  const webInstallationService = new WebInstallationService(win.webContents);
  const seriesBrainService = new SeriesBrainService(win.webContents);
  const dubbingService = new DubbingService(win.webContents, seriesBrainService);
  ipcMain.handle('dubbing:transcribe-media', (_event, req: TranscribeMediaRequest) =>
    dubbingService.transcribeMediaToSubtitles(req)
  );
  win.once('closed', () => ipcMain.removeHandler('dubbing:transcribe-media'));
  const pipeline = dubbingService.pipeline;
  const dubbingHandlers = {
    'dubbing:list-voiceprints': (_event: Electron.IpcMainInvokeEvent, filter?: Parameters<DubbingService['listVoiceprints']>[0]) =>
      dubbingService.listVoiceprints(filter),
    'dubbing:delete-voiceprint': (_event: Electron.IpcMainInvokeEvent, key: Parameters<DubbingService['deleteVoiceprint']>[0]) =>
      dubbingService.deleteVoiceprint(key),
    'dubbing:list-series-golden-refs': (_event: Electron.IpcMainInvokeEvent, seriesId: string) =>
      dubbingService.listSeriesGoldenRefs(seriesId),
    'dubbing:promote-series-golden-ref': (
      _event: Electron.IpcMainInvokeEvent, request: Parameters<DubbingService['promoteSeriesGoldenRef']>[0]
    ) => dubbingService.promoteSeriesGoldenRef(request),
    'dubbing:delete-series-golden-ref': (_event: Electron.IpcMainInvokeEvent, seriesId: string, speakerKey: string) =>
      dubbingService.deleteSeriesGoldenRef(seriesId, speakerKey),
    'dubbing:pipeline-start': (_event: Electron.IpcMainInvokeEvent, request: StartUnifiedPipelineRequest) =>
      pipeline.startUnifiedPipeline(request),
    'dubbing:pipeline-pause': (_event: Electron.IpcMainInvokeEvent, projectId: string) =>
      pipeline.pausePipeline(projectId),
    'dubbing:pipeline-resume': (_event: Electron.IpcMainInvokeEvent, projectId: string) =>
      pipeline.resumePipeline(projectId),
    'dubbing:pipeline-state': (_event: Electron.IpcMainInvokeEvent, projectId: string) =>
      pipeline.getPipelineState(projectId),
    'dubbing:pipeline-feedback': (_event: Electron.IpcMainInvokeEvent, projectId: string, feedback: PipelineFeedbackInput) =>
      pipeline.submitPipelineFeedback(projectId, feedback),
    'dubbing:pipeline-resolve-series-note': (
      _event: Electron.IpcMainInvokeEvent, projectId: string, feedbackId: string, decision: SeriesNoteDecision
    ) => pipeline.resolveSeriesNoteFeedback(projectId, feedbackId, decision),
    'dubbing:pipeline-reset': (_event: Electron.IpcMainInvokeEvent, projectId: string) =>
      pipeline.resetPipeline(projectId)
  };
  for (const [channel, handler] of Object.entries(dubbingHandlers)) ipcMain.handle(channel, handler);
  win.once('closed', () => {
    for (const channel of Object.keys(dubbingHandlers)) ipcMain.removeHandler(channel);
  });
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

  const loadWindow = app.isPackaged
    ? win.loadFile(path.join(__dirname, '../dub-ai/browser/index.html'))
    : win.loadURL('http://localhost:4200/');
  void loadWindow.catch((error) => console.error('[Main] Could not load application window', error));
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
