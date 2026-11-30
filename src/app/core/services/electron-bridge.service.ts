import { Injectable } from '@angular/core';
import type { Content } from '../../../../electron/DTOs/content';
import type { AppConfigSummary, SelectedMediaFile } from '../models/workspace.models';

@Injectable({
  providedIn: 'root'
})
export class ElectronBridgeService {
  get isElectron(): boolean {
    return typeof window !== 'undefined' && typeof window.API !== 'undefined';
  }

  async setupChecker(): Promise<number> {
    if (this.isElectron && typeof window.API.SetupChecker === 'function') {
      return window.API.SetupChecker();
    }
    return 0;
  }

  async selectDirectory(): Promise<string> {
    if (this.isElectron && typeof window.API.SelectDirectory === 'function') {
      return window.API.SelectDirectory();
    }
    return 'C:\\Users\\Studio\\Videos\\DubAI';
  }

  async setGptToken(token: string): Promise<boolean> {
    if (this.isElectron && typeof window.API.SetGPTToken === 'function') {
      return window.API.SetGPTToken(token);
    }
    return true;
  }

  async getConfig(): Promise<AppConfigSummary> {
    if (this.isElectron && typeof window.API.GetConfig === 'function') {
      return window.API.GetConfig();
    }
    return {
      videosDirectory: 'C:\\Users\\Studio\\Videos\\DubAI (Tarayıcı Önizleme)',
      hasGptToken: true,
      maskedGptToken: 'sk-p••••••••demo',
      ffmpegInstalled: true
    };
  }

  async selectMediaFile(): Promise<SelectedMediaFile | null> {
    if (this.isElectron && typeof window.API.SelectMediaFile === 'function') {
      return window.API.SelectMediaFile();
    }
    return null;
  }

  async getContent(url: string): Promise<Content> {
    if (this.isElectron && typeof window.API.GetContent === 'function') {
      return window.API.GetContent(url);
    }

    // Browser dev fallback so UI flow can be tested without Electron
    await new Promise((resolve) => setTimeout(resolve, 650));
    let host = 'web';
    try {
      host = new URL(url).hostname.replace('www.', '');
    } catch {
      throw new Error('Geçersiz URL formatı.');
    }

    return {
      id: `demo-${Date.now()}`,
      title: `İçe Aktarılan Medya (${host})`,
      duration: 128,
      duration_string: '02:08',
      uploader: host,
      webpage_url: url,
      resolution: '1920x1080',
      ext: 'mp4'
    } as Content;
  }
}
