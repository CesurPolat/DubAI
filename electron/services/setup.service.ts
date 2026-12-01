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

export interface OpenRouterTtsModelInfo {
  id: string;
  name: string;
  supportedVoices: string[];
}

export interface AppConfigSummary {
  videosDirectory: string;
  aiProvider: AiProvider;
  ttsProvider: AiProvider;
  hasGptToken: boolean;
  maskedGptToken: string;
  hasOpenRouterToken: boolean;
  maskedOpenRouterToken: string;
  openRouterModel: string;
  openRouterTtsModel: string;
  openRouterTtsVoice: string;
  openRouterTtsInstructions: string;
  uvrModel: string;
  uvrInstalled: boolean;
  useGpu: boolean;
  gpuName: string;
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
    ipcMain.handle('setTtsProvider', (event, provider: AiProvider) => this.setTtsProvider(provider));
    ipcMain.handle('setOpenRouterToken', (event, token: string) => this.setOpenRouterToken(token));
    ipcMain.handle('setOpenRouterModel', (event, model: string) => this.setOpenRouterModel(model));
    ipcMain.handle('setOpenRouterTtsModel', (event, model: string) => this.setOpenRouterTtsModel(model));
    ipcMain.handle('setOpenRouterTtsVoice', (event, voice: string) => this.setOpenRouterTtsVoice(voice));
    ipcMain.handle('setOpenRouterTtsInstructions', (event, instructions: string) =>
      this.setOpenRouterTtsInstructions(instructions)
    );
    ipcMain.handle('setUvrModel', (event, model: string) => this.setUvrModel(model));
    ipcMain.handle('setUseGpu', (event, enabled: boolean) => this.setUseGpu(enabled));
    ipcMain.handle('installUvrCli', async (_event, gpu?: boolean) => this.installUvrCli(gpu));
    ipcMain.handle('getOpenRouterTtsModels', async () => this.getOpenRouterTtsModels());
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

  setTtsProvider(provider: AiProvider): boolean {
    const safe: AiProvider = provider === 'openrouter' ? 'openrouter' : 'openai';
    ConfigService.set('ttsProvider', safe);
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

  setOpenRouterTtsModel(model: string): boolean {
    const trimmed = model.trim() || 'openai/gpt-4o-mini-tts-2025-12-15';
    ConfigService.set('openRouterTtsModel', trimmed);
    return true;
  }

  setOpenRouterTtsVoice(voice: string): boolean {
    ConfigService.set('openRouterTtsVoice', voice.trim());
    return true;
  }

  setOpenRouterTtsInstructions(instructions: string): boolean {
    ConfigService.set('openRouterTtsInstructions', instructions.trim());
    return true;
  }

  setUvrModel(model: string): boolean {
    const trimmed = model.trim() || 'UVR-MDX-NET-Inst_HQ_3.onnx';
    ConfigService.set('uvrModel', trimmed);
    return true;
  }

  setUseGpu(enabled: boolean): boolean {
    ConfigService.set('useGpu', Boolean(enabled));
    return true;
  }

  async detectNvidiaGpu(): Promise<string> {
    return new Promise((resolve) => {
      exec('nvidia-smi --query-gpu=name --format=csv,noheader', (err, stdout) => {
        if (err || !stdout) {
          resolve('');
        } else {
          resolve(stdout.split('\n')[0].trim());
        }
      });
    });
  }

  async checkUvrInstalled(): Promise<boolean> {
    const tryCmd = (cmd: string) =>
      new Promise<boolean>((resolve) => {
        exec(cmd, (err) => resolve(!err));
      });

    if (await tryCmd('audio-separator --version')) return true;
    if (await tryCmd('py -c "from audio_separator.utils.cli import main; main()" --version')) return true;
    if (await tryCmd('python -c "from audio_separator.utils.cli import main; main()" --version')) return true;
    return false;
  }

  async installUvrCli(gpu = false): Promise<{ ok: boolean; message: string }> {
    const pkg = gpu ? '"audio-separator[gpu]" audioread' : '"audio-separator[cpu]" audioread';
    const label = gpu ? 'UVR GPU (CUDA)' : 'UVR CLI (CPU)';
    return new Promise((resolve) => {
      exec(`py -m pip install --upgrade ${pkg}`, { maxBuffer: 25 * 1024 * 1024 }, (err, _stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, message: `${label} başarıyla kuruldu.` });
          return;
        }
        exec(`pip install --upgrade ${pkg}`, { maxBuffer: 25 * 1024 * 1024 }, (err2, _s2, stderr2) => {
          if (!err2) {
            resolve({ ok: true, message: `${label} başarıyla kuruldu.` });
          } else {
            resolve({
              ok: false,
              message: `Kurulum başarısız: ${(stderr2 || stderr || err2.message).slice(-240)}`
            });
          }
        });
      });
    });
  }

  async getOpenRouterTtsModels(): Promise<OpenRouterTtsModelInfo[]> {
    const response = await fetch('https://openrouter.ai/api/v1/models?output_modalities=speech', {
      headers: {
        'HTTP-Referer': 'https://dubai.local',
        'X-Title': 'DubAI Studio'
      }
    });
    if (!response.ok) {
      throw new Error(`OpenRouter TTS modelleri alınamadı (${response.status}).`);
    }

    const payload = (await response.json()) as {
      data?: Array<{
        id?: string;
        name?: string;
        supported_voices?: Array<string | { id?: string; voice_id?: string; name?: string }>;
        architecture?: {
          supported_voices?: Array<string | { id?: string; voice_id?: string; name?: string }>;
        };
      }>;
    };

    const list = payload.data || [];
    return list
      .filter((m) => Boolean(m.id))
      .map((m) => {
        const rawVoices = m.supported_voices || m.architecture?.supported_voices || [];
        const supportedVoices = rawVoices
          .map((v) => (typeof v === 'string' ? v : v.id || v.voice_id || v.name || ''))
          .filter(Boolean);
        return {
          id: m.id!,
          name: m.name || m.id!,
          supportedVoices
        };
      });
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
    const ttsProvider: AiProvider = ConfigService.get('ttsProvider') || aiProvider;
    const gptToken = ConfigService.get('gptToken') || '';
    const openRouterToken = ConfigService.get('openRouterToken') || '';
    const openRouterModel = ConfigService.get('openRouterModel') || 'openai/gpt-4o-mini';
    const openRouterTtsModel =
      ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15';
    const openRouterTtsVoice = ConfigService.get('openRouterTtsVoice') || '';
    const openRouterTtsInstructions = ConfigService.get('openRouterTtsInstructions') || '';
    const uvrModel = ConfigService.get('uvrModel') || 'UVR-MDX-NET-Inst_HQ_3.onnx';
    const hasGptToken = gptToken.trim().length > 0;
    const hasOpenRouterToken = openRouterToken.trim().length > 0;
    const [ffmpegInstalled, uvrInstalled, gpuName] = await Promise.all([
      this.checkFFmpeg(),
      this.checkUvrInstalled(),
      this.detectNvidiaGpu()
    ]);
    const storedUseGpu = ConfigService.get('useGpu');
    const useGpu = storedUseGpu !== undefined ? storedUseGpu : Boolean(gpuName);

    return {
      videosDirectory,
      aiProvider,
      ttsProvider,
      hasGptToken,
      maskedGptToken: this.maskToken(gptToken),
      hasOpenRouterToken,
      maskedOpenRouterToken: this.maskToken(openRouterToken),
      openRouterModel,
      openRouterTtsModel,
      openRouterTtsVoice,
      openRouterTtsInstructions,
      uvrModel,
      uvrInstalled,
      useGpu,
      gpuName,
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
