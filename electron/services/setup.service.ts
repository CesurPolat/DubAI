import { ipcMain, dialog } from "electron";
import { exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from "./config.service";

export enum SetupStatus {
  OK = 0,
  NO_VIDEOS_DIRECTORY = -1,
  NO_GPT_TOKEN = -2,
  NO_FFMPEG = -3,
}

export interface AppConfigSummary {
  videosDirectory: string;
  hasGptToken: boolean;
  maskedGptToken: string;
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
    ConfigService.set('gptToken', token);
    return true;
  }

  async getConfig(): Promise<AppConfigSummary> {
    const videosDirectory = ConfigService.get('videosDirectory') || '';
    const token = ConfigService.get('gptToken') || '';
    const hasGptToken = token.trim().length > 0;
    const maskedGptToken = hasGptToken
      ? `${token.slice(0, 4)}••••••••${token.slice(-4)}`
      : '';
    const ffmpegInstalled = await this.checkFFmpeg();

    return {
      videosDirectory,
      hasGptToken,
      maskedGptToken,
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

    if (!ConfigService.has('gptToken'))
      return SetupStatus.NO_GPT_TOKEN;

    if (!(await this.checkFFmpeg()))
      return SetupStatus.NO_FFMPEG;

    return SetupStatus.OK;

  }

}
