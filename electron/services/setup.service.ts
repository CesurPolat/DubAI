import { ipcMain, dialog } from "electron";
import { exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { AiProvider, ConfigService } from "./config.service";

export enum SetupStatus {
  OK = 0,
  NO_VIDEOS_DIRECTORY = -1,
  NO_GPT_TOKEN = -2,
  NO_FFMPEG = -3,
}

export interface AppConfigSummary {
  videosDirectory: string;
  aiProvider: AiProvider;
  hasGptToken: boolean;
  maskedGptToken: string;
  hasOpenRouterToken: boolean;
  maskedOpenRouterToken: string;
  openRouterModel: string;
  ffmpegInstalled: boolean;
}

export interface SelectedMediaFile {
  path: string;
  name: string;
  size: number;
  ext: string;
}

export class SetupService {

  constructor() {
    this.initListeners();
  }

  initListeners(): void {
    ipcMain.handle('selectVideosDirectory', () => this.selectVideosDirectory());
    ipcMain.handle('setGPTToken', (event, token: string) => this.setGPTToken(token));
    ipcMain.handle('setAiProvider', (event, provider: AiProvider) => this.setAiProvider(provider));
    ipcMain.handle('setOpenRouterToken', (event, token: string) => this.setOpenRouterToken(token));
    ipcMain.handle('setOpenRouterModel', (event, model: string) => this.setOpenRouterModel(model));
    ipcMain.handle('setupChecker', async () => this.setupChecker());
    ipcMain.handle('getConfig', async () => this.getConfig());
    ipcMain.handle('selectMediaFile', () => this.selectMediaFile());
  }

  selectVideosDirectory(): string {

    const result = dialog.showOpenDialogSync({
      properties: ['openDirectory']
    })?.[0] || '-1';

    if (result !== '-1') {
      ConfigService.set('videosDirectory', result);
    }

    return result;

  }

  selectMediaFile(): SelectedMediaFile | null {
    const result = dialog.showOpenDialogSync({
      properties: ['openFile'],
      filters: [
        {
          name: 'Media Files',
          extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'mp3', 'wav', 'm4a', 'ogg']
        }
      ]
    })?.[0];

    if (!result) return null;

    let size = 0;
    try {
      size = fs.statSync(result).size;
    } catch {
      size = 0;
    }

    return {
      path: result,
      name: path.basename(result),
      size,
      ext: path.extname(result).replace('.', '').toLowerCase()
    };
  }

  setGPTToken(token: string): boolean {
    ConfigService.set('gptToken', token.trim());
    return true;
  }

  setAiProvider(provider: AiProvider): boolean {
    const safe: AiProvider = provider === 'openrouter' ? 'openrouter' : 'openai';
    ConfigService.set('aiProvider', safe);
    return true;
  }

  setOpenRouterToken(token: string): boolean {
    ConfigService.set('openRouterToken', token.trim());
    return true;
  }

  setOpenRouterModel(model: string): boolean {
    const trimmed = model.trim() || 'openai/gpt-4o-mini';
    ConfigService.set('openRouterModel', trimmed);
    return true;
  }

  private maskToken(token: string): string {
    const trimmed = token.trim();
    if (!trimmed) return '';
    if (trimmed.length <= 8) return '••••••••';
    return `${trimmed.slice(0, 4)}••••••••${trimmed.slice(-4)}`;
  }

  async getConfig(): Promise<AppConfigSummary> {
    const videosDirectory = ConfigService.get('videosDirectory') || '';
    const aiProvider: AiProvider = ConfigService.get('aiProvider') || 'openai';
    const gptToken = ConfigService.get('gptToken') || '';
    const openRouterToken = ConfigService.get('openRouterToken') || '';
    const openRouterModel = ConfigService.get('openRouterModel') || 'openai/gpt-4o-mini';
    const hasGptToken = gptToken.trim().length > 0;
    const hasOpenRouterToken = openRouterToken.trim().length > 0;
    const ffmpegInstalled = await this.checkFFmpeg();

    return {
      videosDirectory,
      aiProvider,
      hasGptToken,
      maskedGptToken: this.maskToken(gptToken),
      hasOpenRouterToken,
      maskedOpenRouterToken: this.maskToken(openRouterToken),
      openRouterModel,
      ffmpegInstalled
    };
  }

  async checkFFmpeg(): Promise<boolean> {
    return new Promise((resolve) => {
      exec('ffmpeg -version', (error, stdout, stderr) => {
        if (error) {
          console.log('FFmpeg not found:', error.message);
          resolve(false);
        } else {
          console.log('FFmpeg found:', stdout.split('\n')[0]);
          resolve(true);
        }
      });
    });
  }

  async setupChecker(): Promise<number> {
    if (!ConfigService.has('videosDirectory'))
      return SetupStatus.NO_VIDEOS_DIRECTORY;

    const hasAnyKey =
      Boolean((ConfigService.get('gptToken') || '').trim()) ||
      Boolean((ConfigService.get('openRouterToken') || '').trim());
    if (!hasAnyKey)
      return SetupStatus.NO_GPT_TOKEN;

    if (!(await this.checkFFmpeg()))
      return SetupStatus.NO_FFMPEG;

    return SetupStatus.OK;

  }

}
