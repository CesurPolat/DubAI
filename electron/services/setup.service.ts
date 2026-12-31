import { ipcMain, dialog } from "electron";
import { exec, execFile, spawn } from 'child_process';
import { beginDependencyProgress, type DependencyId } from './dependency-progress';
import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_OPENROUTER_DECISION_MODEL, FALLBACK_OPENROUTER_DECISION_MODELS, FALLBACK_OPENROUTER_STT_MODELS,
  getOpenRouterDecisionModelProvider, type OpenRouterDecisionModelInfo, type OpenRouterSttModelInfo
} from '../../shared/studio-presets';
import { fetchOpenRouterDecisionCatalog } from '../modules/ai/decision-client.service';
import {
  AiProvider,
  ConfigService,
  DEFAULT_OPENROUTER_MODEL,
  OpenRouterTaskModels,
  PartialStudioSettings,
  StudioSettings,
  StudioSettingsSection,
  TranslationRule,
  UiLanguage
} from "./config.service";

export enum SetupStatus {
  OK = 0,
  NO_VIDEOS_DIRECTORY = -1,
  NO_GPT_TOKEN = -2,
  NO_FFMPEG = -3,
}

export interface OpenRouterTtsModelInfo {
  id: string;
  name: string;
  description?: string;
  supportedVoices: string[];
  supportsAudioReference: boolean;
  maxAudioReferences: number;
  supportsSpeed: boolean;
  speedMin?: number;
  speedMax?: number;
  supportsWordTimings: boolean;
  pricePerMillionChars: number | null;
  isFree: boolean;
}

export interface OpenRouterLlmModelInfo {
  supportsAudioInput: boolean;
  id: string;
  name: string;
  provider: string;
  contextLength: number;
  promptPricePerM: number | null;
  completionPricePerM: number | null;
  isFree: boolean;
}

let cachedLlmModels: { fetchedAt: number; models: OpenRouterLlmModelInfo[] } | null = null;
const LLM_CATALOG_TTL_MS = 10 * 60 * 1000;

export async function fetchOpenRouterLlmCatalog(forceRefresh = false): Promise<OpenRouterLlmModelInfo[]> {
  if (!forceRefresh && cachedLlmModels && Date.now() - cachedLlmModels.fetchedAt < LLM_CATALOG_TTL_MS) {
    return cachedLlmModels.models;
  }

  const response = await fetch('https://openrouter.ai/api/v1/models', {
    headers: {
      'HTTP-Referer': 'https://dubai.local',
      'X-Title': 'DubAI Studio'
    }
  });
  if (!response.ok) {
    throw new Error(`OpenRouter LLM modelleri alınamadı (${response.status}).`);
  }

  const payload = (await response.json()) as {
    data?: Array<{
      id?: string;
      name?: string;
      context_length?: number;
      pricing?: { prompt?: string | number; completion?: string | number };
      architecture?: { input_modalities?: string[]; output_modalities?: string[] };
    }>;
  };

  const list = payload.data || [];
  const models: OpenRouterLlmModelInfo[] = list
    .filter((m) => {
      if (!m.id) return false;
      const outMods = m.architecture?.output_modalities;
      if (Array.isArray(outMods) && outMods.length > 0 && !outMods.includes('text')) return false;
      return true;
    })
    .map((m) => {
      const id = m.id!;
      const provider = id.includes('/') ? id.split('/')[0] : 'other';
      const rawPrompt = m.pricing?.prompt;
      const promptNum = rawPrompt !== undefined && rawPrompt !== null ? Number(rawPrompt) : NaN;
      const promptPricePerM = Number.isFinite(promptNum) && promptNum >= 0 ? Math.round(promptNum * 1_000_000 * 100) / 100 : null;
      const rawCompletion = m.pricing?.completion;
      const completionNum = rawCompletion !== undefined && rawCompletion !== null ? Number(rawCompletion) : NaN;
      const completionPricePerM = Number.isFinite(completionNum) && completionNum >= 0 ? Math.round(completionNum * 1_000_000 * 100) / 100 : null;
      const isFree = id.toLowerCase().includes(':free') || (promptPricePerM === 0 && (completionPricePerM === null || completionPricePerM === 0));
      return {
        id,
        name: m.name || id,
        supportsAudioInput: m.architecture?.input_modalities?.includes('audio') === true,
        provider,
        contextLength: Number(m.context_length || 0),
        promptPricePerM,
        completionPricePerM,
        isFree
      };
    });

  cachedLlmModels = { fetchedAt: Date.now(), models };
  return models;
}

let cachedTtsModels: { fetchedAt: number; models: OpenRouterTtsModelInfo[] } | null = null;
const TTS_CATALOG_TTL_MS = 10 * 60 * 1000;

let cachedSttModels: { fetchedAt: number; models: OpenRouterSttModelInfo[] } | undefined;
const STT_CATALOG_TTL_MS = 10 * 60 * 1000;

let cachedDecisionModels: { fetchedAt: number; models: OpenRouterDecisionModelInfo[] } | undefined;
let pendingDecisionModels: Promise<OpenRouterDecisionModelInfo[]> | undefined;
const DECISION_CATALOG_TTL_MS = 10 * 60 * 1000;

async function loadOpenRouterDecisionModels(): Promise<OpenRouterDecisionModelInfo[]> {
  const catalog = await fetchOpenRouterDecisionCatalog(undefined, undefined, 5_000);
  const models = new Map<string, OpenRouterDecisionModelInfo>();
  for (const model of catalog) {
    const id = model.id.trim();
    if (models.has(id)) continue;
    const modalities = model.architecture?.input_modalities;
    const inputs = Array.isArray(modalities) ? modalities : [];
    const rawPrompt = model.pricing?.prompt;
    const promptPrice = typeof rawPrompt === 'number' || (typeof rawPrompt === 'string' && rawPrompt.trim())
      ? Number(rawPrompt) : NaN;
    const pricePerMillion = promptPrice * 1_000_000;
    const isFree = id.toLowerCase().endsWith(':free') || promptPrice === 0;
    const pricingLabel = !isFree && pricePerMillion > 0 && Number.isFinite(pricePerMillion)
      ? `$${pricePerMillion.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}/M`
      : undefined;
    models.set(id, {
      id,
      name: (typeof model.name === 'string' && model.name.trim()) || id,
      provider: getOpenRouterDecisionModelProvider(id),
      supportsImage: inputs.includes('image'),
      supportsAudio: inputs.includes('audio'),
      supportsVideo: inputs.includes('video'),
      isFree,
      ...(pricingLabel ? { pricingLabel } : {})
    });
  }
  if (!models.size) {
    cachedDecisionModels = undefined;
    return [...FALLBACK_OPENROUTER_DECISION_MODELS];
  }
  const priority = (model: OpenRouterDecisionModelInfo) =>
    model.id === DEFAULT_OPENROUTER_DECISION_MODEL ? 2 : Number(model.supportsAudio && model.supportsImage);
  const sorted = [...models.values()].sort((a, b) =>
    priority(b) - priority(a) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  );
  cachedDecisionModels = { fetchedAt: Date.now(), models: sorted };
  return sorted;
}

interface OpenRouterSttCatalogEntry {
  id: string;
  name?: string;
  pricing?: Record<string, string | number | null>;
  pricing_label?: string;
}

async function fetchSttCatalog(endpoint: string): Promise<OpenRouterSttCatalogEntry[]> {
  try {
    const response = await fetch('https://openrouter.ai/api/v1/' + endpoint, {
      headers: { 'HTTP-Referer': 'https://github.com/CesurPolat/DubAI', 'X-Title': 'DubAI' },
      signal: AbortSignal.timeout(5_000)
    });
    if (!response.ok) return [];
    const payload = await response.json() as { data?: OpenRouterSttCatalogEntry[] };
    if (!Array.isArray(payload.data)) return [];
    return payload.data.flatMap((model) => {
      const id = typeof model?.id === 'string' ? model.id.trim() : '';
      return id ? [{ ...model, id }] : [];
    });
  } catch {
    return [];
  }
}

export async function fetchOpenRouterTtsCatalog(forceRefresh = false): Promise<OpenRouterTtsModelInfo[]> {
  if (!forceRefresh && cachedTtsModels && Date.now() - cachedTtsModels.fetchedAt < TTS_CATALOG_TTL_MS) {
    return cachedTtsModels.models;
  }

  const response = await fetch('https://openrouter.ai/api/v1/audio/speech/models', {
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
      description?: string;
      pricing?: { character?: string | number; prompt?: string | number; audio?: string | number };
      endpoints?: Array<{ pricing?: { character?: string | number; prompt?: string | number; audio?: string | number } }>;
      supported_voices?: Array<string | { id?: string; voice_id?: string; name?: string }>;
      input_modalities?: Array<{
        type?: string;
        supported_inputs?: {
          references?: { type?: string; min?: number; max?: number };
        };
      }>;
      output_modalities?: Array<{
        type?: string;
        supported_parameters?: {
          voice?: { type?: string; values?: string[] };
          speed?: { min?: number; max?: number };
          timestamp_granularities?: { values?: string[] };
        };
      }>;
    }>;
  };

  const list = payload.data || [];
  const models: OpenRouterTtsModelInfo[] = list
    .filter((m) => Boolean(m.id))
    .map((m) => {
      const id = m.id!;
      const speechOut = (m.output_modalities || []).find((o) => o.type === 'speech');
      const parameters = speechOut?.supported_parameters;
      const enumVoices = parameters?.voice?.values || [];
      const speed = parameters?.speed;
      const speedMin = typeof speed?.min === 'number' && Number.isFinite(speed.min) ? speed.min : undefined;
      const speedMax = typeof speed?.max === 'number' && Number.isFinite(speed.max) ? speed.max : undefined;
      const legacyVoices = (m.supported_voices || [])
        .map((v) => (typeof v === 'string' ? v : v.id || v.voice_id || v.name || ''))
        .filter(Boolean);
      const supportedVoices = Array.from(new Set([...enumVoices, ...legacyVoices]));

      const audioIn = (m.input_modalities || []).find((i) => i.type === 'audio');
      const refMax = Number(audioIn?.supported_inputs?.references?.max || 0);
      const supportsAudioReference = Boolean(audioIn && refMax > 0);

      const rawPricing = m.pricing || m.endpoints?.[0]?.pricing;
      const rawCharPrice = rawPricing?.character ?? rawPricing?.prompt;
      const charPriceNum = rawCharPrice !== undefined && rawCharPrice !== null ? Number(rawCharPrice) : NaN;
      const pricePerMillionChars =
        Number.isFinite(charPriceNum) && charPriceNum >= 0
          ? Math.round(charPriceNum * 1_000_000 * 100) / 100
          : null;

      return {
        id,
        name: m.name || id,
        description: m.description || '',
        supportedVoices,
        supportsAudioReference,
        maxAudioReferences: supportsAudioReference ? refMax : 0,
        supportsSpeed: Boolean(speed),
        speedMin,
        speedMax,
        supportsWordTimings: parameters?.timestamp_granularities?.values?.includes('word') ?? false,
        pricePerMillionChars,
        isFree: id.toLowerCase().includes(':free') || pricePerMillionChars === 0
      };
    });

  cachedTtsModels = { fetchedAt: Date.now(), models };
  return models;
}

export interface SystemStatusSummary {
  ffmpegInstalled: boolean;
  uvrInstalled: boolean;
  uvrCudaReady: boolean;
  fasterWhisperReady: boolean;
  clearVoiceReady: boolean;
  serReady: boolean;
  gpuName: string;
  systemStatusChecked: boolean;
}

export interface AppConfigSummary extends Omit<SystemStatusSummary, 'systemStatusChecked'> {
  uiLanguage: UiLanguage;
  videosDirectory: string;
  aiProvider: AiProvider;
  ttsProvider: AiProvider;
  hasGptToken: boolean;
  maskedGptToken: string;
  hasOpenRouterToken: boolean;
  maskedOpenRouterToken: string;
  openRouterModel: string;
  openRouterTaskModels: OpenRouterTaskModels;
  openRouterTtsModel: string;
  openRouterTtsVoice: string;
  openRouterTtsInstructions: string;
  uvrModel: string;
  useGpu: boolean;
  systemStatusChecked?: boolean;
  studioSettings: StudioSettings;
}

export interface SelectedMediaFile {
  path: string;
  name: string;
  size: number;
  ext: string;
}

const PYTHON_RUNNERS = process.platform === 'win32' ? ['py', 'python'] : ['python3', 'python'];
type PythonDependency = 'faster_whisper' | 'clearvoice' | 'funasr';
type InstallResult = { ok: boolean; message: string };
type InstallProgress = ReturnType<typeof beginDependencyProgress>;

export class SetupService {
  private systemStatusCache: SystemStatusSummary | null = null;
  private systemStatusPromise: Promise<SystemStatusSummary> | null = null;
  private pythonInstallInProgress = false;

  constructor() {
    this.initListeners();
    setTimeout(() => void this.getSystemStatus(false), 1500);
  }

  initListeners(): void {
    ipcMain.handle('selectVideosDirectory', () => this.selectVideosDirectory());
    ipcMain.handle('setGPTToken', (event, token: string) => this.setGPTToken(token));
    ipcMain.handle('setAiProvider', (event, provider: AiProvider) => this.setAiProvider(provider));
    ipcMain.handle('setTtsProvider', (event, provider: AiProvider) => this.setTtsProvider(provider));
    ipcMain.handle('setOpenRouterToken', (event, token: string) => this.setOpenRouterToken(token));
    ipcMain.handle('setOpenRouterModel', (event, model: string) => this.setOpenRouterModel(model));
    ipcMain.handle('setOpenRouterTaskModels', (_e, models: Partial<OpenRouterTaskModels>) =>
      ConfigService.setOpenRouterTaskModels(models)
    );
    ipcMain.handle('setOpenRouterTtsModel', (event, model: string) => this.setOpenRouterTtsModel(model));
    ipcMain.handle('setOpenRouterTtsVoice', (event, voice: string) => this.setOpenRouterTtsVoice(voice));
    ipcMain.handle('setOpenRouterTtsInstructions', (event, instructions: string) =>
      this.setOpenRouterTtsInstructions(instructions)
    );
    ipcMain.handle('setUvrModel', (event, model: string) => this.setUvrModel(model));
    ipcMain.handle('setUseGpu', (event, enabled: boolean) => this.setUseGpu(enabled));
    ipcMain.handle('installUvrCli', async (_event, gpu?: boolean) => this.installUvrCli(gpu));
    ipcMain.handle('installFasterWhisper', () => this.installFasterWhisper());
    ipcMain.handle('installClearVoice', () => this.installClearVoice());
    ipcMain.handle('installLocalSer', () => this.installLocalSer());
    ipcMain.handle('getOpenRouterTtsModels', async (_e, forceRefresh?: boolean) =>
      this.getOpenRouterTtsModels(Boolean(forceRefresh))
    );
    ipcMain.handle('getOpenRouterLlmModels', async (_e, forceRefresh?: boolean) =>
      this.getOpenRouterLlmModels(Boolean(forceRefresh))
    );
    ipcMain.handle('getSystemStatus', async (_e, forceRefresh?: boolean) =>
      this.getSystemStatus(Boolean(forceRefresh))
    );
    ipcMain.handle('setupChecker', async () => this.setupChecker());
    ipcMain.handle('getConfig', async () => this.getConfig());
    ipcMain.handle('setUiLanguage', (_event, lang: UiLanguage) => ConfigService.setUiLanguage(lang));
    ipcMain.handle('selectMediaFile', () => this.selectMediaFile());
    ipcMain.handle('getTranslationRules', () => ConfigService.getTranslationRules());
    ipcMain.handle('saveTranslationRules', (_e, rules: TranslationRule[]) =>
      ConfigService.setTranslationRules(rules)
    );
    ipcMain.handle('resetTranslationRules', () => ConfigService.resetTranslationRules());
    ipcMain.handle('getStudioSettings', () => ConfigService.getStudioSettings());
    ipcMain.handle('setStudioSettings', (_e, partial: PartialStudioSettings) =>
      ConfigService.setStudioSettings(partial)
    );
    ipcMain.handle('resetStudioSettings', (_e, section?: StudioSettingsSection) =>
      ConfigService.resetStudioSettings(section)
    );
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
    const trimmed = model.trim() || DEFAULT_OPENROUTER_MODEL;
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

  private async resolvePythonRunner(): Promise<string> {
    for (const runner of PYTHON_RUNNERS) {
      if ((await this.runPython(runner, ['-m', 'pip', '--version'], 10_000)).ok) return runner;
    }
    return '';
  }

  private runPython(runner: string, args: string[], timeout?: number): Promise<InstallResult> {
    return new Promise((resolve) => {
      execFile(runner, args, { windowsHide: true, timeout, env: { ...process.env, PIP_NO_INPUT: '1' } },
        (error, stdout, stderr) => resolve({
          ok: !error,
          message: (error ? stderr.trim() || error.message : stdout.trim()).slice(-500)
        })
      );
    });
  }

  private probePythonImport(runner: string, module: PythonDependency): Promise<InstallResult> {
    return this.runPython(runner, ['-c', `import ${module}`], 15_000);
  }

  private async checkPythonDependency(module: PythonDependency): Promise<boolean> {
    for (const runner of PYTHON_RUNNERS) {
      if ((await this.probePythonImport(runner, module)).ok) return true;
    }
    return false;
  }

  private async runPythonInstall(
    id: DependencyId,
    install: (progress: InstallProgress) => Promise<InstallResult>
  ): Promise<InstallResult> {
    if (this.pythonInstallInProgress) {
      return { ok: false, message: 'Another Python dependency installation is in progress.' };
    }
    this.pythonInstallInProgress = true;
    let progress: InstallProgress | undefined;
    let ok = false;
    try {
      progress = beginDependencyProgress(id, 'package');
      const result = await install(progress);
      ok = result.ok;
      return result;
    } finally {
      // Let any existing probe finish before invalidating its cached result.
      await this.systemStatusPromise?.catch(() => undefined);
      this.systemStatusCache = null;
      this.pythonInstallInProgress = false;
      progress?.finish(ok);
    }
  }

  private async runPip(runner: string, args: string[], progress: InstallProgress): Promise<InstallResult> {
    // pip's raw format reports byte counts even when stdout is a pipe. Keep only
    // the diagnostic tail in memory, since CUDA wheels can produce very long logs.
    const run = (options: string[]) => new Promise<InstallResult>((resolve) => {
      const child = spawn(runner, ['-u', '-m', 'pip', ...args, ...options], {
        windowsHide: true, env: { ...process.env, PIP_NO_INPUT: '1', PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => progress.write(chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-500);
        progress.write(chunk);
      });
      child.once('error', error => resolve({ ok: false, message: error.message }));
      child.once('close', code => resolve({ ok: code === 0, message: stderr.trim() || `pip exit ${code}` }));
    });
    if (args[0] !== 'install') return run([]);
    const result = await run(['--progress-bar', 'raw']);
    // Older pip versions reject raw before processing the installation. Do not
    // replay actual installation failures, which could leave partial changes.
    if (!result.ok && /--progress-bar.*invalid choice.*raw/i.test(result.message)) {
      return run(['--progress-bar', 'on']);
    }
    return result;
  }

  private installPythonDependency(
    pkgs: ReadonlyArray<'faster-whisper' | 'clearvoice' | 'funasr' | 'modelscope'>,
    module: PythonDependency
  ): Promise<InstallResult> {
    const id = module === 'funasr' ? 'local-ser' : module === 'faster_whisper' ? 'faster-whisper' : 'clearvoice';
    return this.runPythonInstall(id, async progress => {
      const runner = await this.resolvePythonRunner();
      if (!runner) return { ok: false, message: 'Python and pip are required.' };

      progress.stage('installing', pkgs[0]);
      const installed = await this.runPip(runner, ['install', '--upgrade', ...pkgs], progress);
      if (!installed.ok) return installed;

      progress.stage('verifying', module);
      const imported = await this.probePythonImport(runner, module);
      return imported.ok ? { ok: true, message: `${pkgs.join(', ')} installed successfully.` } : imported;
    });
  }

  installFasterWhisper(): Promise<InstallResult> {
    return this.installPythonDependency(['faster-whisper'], 'faster_whisper');
  }

  installClearVoice(): Promise<InstallResult> {
    return this.installPythonDependency(['clearvoice'], 'clearvoice');
  }

  installLocalSer(): Promise<InstallResult> {
    return this.installPythonDependency(['funasr', 'modelscope'], 'funasr');
  }

  private execAsync(cmd: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      exec(cmd, { maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ''),
          stderr: String(stderr || (err ? err.message : ''))
        });
      });
    });
  }

  async checkUvrCudaReady(): Promise<boolean> {
    const py = await this.resolvePythonRunner();
    if (!py) return false;
    const probe = await this.execAsync(
      `${py} -c "import torch; print('CUDA_OK' if torch.cuda.is_available() else 'CUDA_NO')"`
    );
    return probe.ok && probe.stdout.includes('CUDA_OK');
  }

  installUvrCli(gpu = false): Promise<InstallResult> {
    return this.runPythonInstall('uvr', progress => this.installUvrPackages(gpu, progress));
  }

  private async installUvrPackages(gpu: boolean, progress: InstallProgress): Promise<InstallResult> {
    const py = await this.resolvePythonRunner();
    if (!py) {
      return {
        ok: false,
        message: 'Python / pip bulunamadı. Lütfen Python 3.10+ kurun.'
      };
    }

    if (!gpu) {
      progress.stage('installing', 'audio-separator[cpu]');
      const res = await this.runPip(py, ['install', '--upgrade', 'audio-separator[cpu]', 'audioread'], progress);
      if (res.ok) {
        return { ok: true, message: 'UVR CLI (CPU) başarıyla kuruldu.' };
      }
      return {
        ok: false,
        message: `CPU kurulumu başarısız: ${res.message.slice(-260)}`
      };
    }

    // GPU (CUDA) kurulumu:
    // 1) Çakışan CPU-only torch ve onnxruntime paketlerini temizle (ortak onnxruntime klasörünün bozulmaması için onnxruntime-gpu da kaldırılır)
    progress.stage('preparing', 'torch');
    await this.runPip(py, ['uninstall', '-y', 'torch', 'torchvision', 'torchaudio', 'onnxruntime', 'onnxruntime-gpu'], progress);

    // 2) PyTorch CUDA tekerleklerini (cu126 -> cu128 -> cu124 sırasıyla) kur
    const cudaIndexes = [
      'https://download.pytorch.org/whl/cu126',
      'https://download.pytorch.org/whl/cu128',
      'https://download.pytorch.org/whl/cu124'
    ];
    let torchInstalled = false;
    let lastTorchErr = '';

    for (const indexUrl of cudaIndexes) {
      progress.stage('installing', `torch+${indexUrl.split('/').pop()}`);
      const res = await this.runPip(py, ['install', '--no-cache-dir', 'torch', 'torchvision', '--index-url', indexUrl], progress);
      if (res.ok) {
        torchInstalled = true;
        break;
      }
      lastTorchErr = res.message;
    }

    if (!torchInstalled) {
      return {
        ok: false,
        message: `PyTorch CUDA kurulumu başarısız: ${lastTorchErr.slice(-260)}`
      };
    }

    // 3) audio-separator[gpu] ve onnxruntime-gpu paketlerini kur
    progress.stage('installing', 'audio-separator[gpu]');
    const uvrRes = await this.runPip(py, ['install', '--upgrade', 'audio-separator[gpu]', 'onnxruntime-gpu', 'audioread'], progress);
    if (!uvrRes.ok) {
      return {
        ok: false,
        message: `audio-separator[gpu] kurulumu başarısız: ${uvrRes.message.slice(-260)}`
      };
    }

    // 4) Gerçekten CUDA aktif mi doğrula
    progress.stage('verifying', 'torch.cuda');
    const cudaReady = await this.checkUvrCudaReady();
    if (cudaReady) {
      ConfigService.set('useGpu', true);
      return {
        ok: true,
        message: 'UVR GPU (PyTorch CUDA + ONNX GPU) başarıyla kuruldu ve doğrulandı!'
      };
    }

    return {
      ok: false,
      message:
        'Paketler kuruldu ancak PyTorch CUDA algılanmadı. NVIDIA sürücünüzün güncel olduğundan emin olun.'
    };
  }

  async getOpenRouterTtsModels(forceRefresh = false): Promise<OpenRouterTtsModelInfo[]> {
    return fetchOpenRouterTtsCatalog(forceRefresh);
  }

  async getOpenRouterDecisionModels(forceRefresh = false): Promise<OpenRouterDecisionModelInfo[]> {
    if (pendingDecisionModels) return pendingDecisionModels;
    if (!forceRefresh && cachedDecisionModels && Date.now() - cachedDecisionModels.fetchedAt < DECISION_CATALOG_TTL_MS) {
      return cachedDecisionModels.models;
    }
    pendingDecisionModels = loadOpenRouterDecisionModels().finally(() => { pendingDecisionModels = undefined; });
    return pendingDecisionModels;
  }

  async getOpenRouterSttModels(forceRefresh = false): Promise<OpenRouterSttModelInfo[]> {
    if (!forceRefresh && cachedSttModels && Date.now() - cachedSttModels.fetchedAt < STT_CATALOG_TTL_MS) {
      return cachedSttModels.models;
    }

    const [catalog, pricedCatalog] = await Promise.all([
      fetchSttCatalog('audio/transcriptions/models'),
      fetchSttCatalog('models?output_modalities=transcription')
    ]);
    const models = new Map<string, OpenRouterSttModelInfo>();
    // Prefer names and pricing from the dedicated catalog, filling in metadata from the filtered catalog.
    const listedModels = new Map(pricedCatalog.map((model) => [model.id, model]));
    for (const model of [...catalog, ...pricedCatalog]) {
      const id = model.id;
      if (models.has(id)) continue;
      const listed = listedModels.get(id);
      const rawPricing = model.pricing ?? listed?.pricing;
      const prices = Object.values(rawPricing ?? {})
        .filter((value) => typeof value === 'number' || (typeof value === 'string' && value.trim()))
        .map(Number)
        .filter((price) => Number.isFinite(price) && price >= 0);
      const isFree = id.toLowerCase().endsWith(':free') || (prices.length > 0 && prices.every((price) => price === 0));
      const pricingLabel = model.pricing_label?.trim() || listed?.pricing_label?.trim()
        || [...new Set(prices.filter((price) => price > 0))]
          .map((price) => '$' + price.toLocaleString('en-US', { maximumSignificantDigits: 4 }))
          .join(' / ');
      models.set(id, {
        id,
        name: model.name?.trim() || listed?.name?.trim() || id,
        provider: id.includes('/') ? id.split('/')[0] : 'other',
        isFree,
        ...(pricingLabel && !isFree ? { pricingLabel } : {})
      });
    }

    if (models.size) {
      cachedSttModels = { fetchedAt: Date.now(), models: [...models.values()] };
    }
    return cachedSttModels?.models ?? [...FALLBACK_OPENROUTER_STT_MODELS];
  }

  async getOpenRouterLlmModels(forceRefresh = false): Promise<OpenRouterLlmModelInfo[]> {
    return fetchOpenRouterLlmCatalog(forceRefresh);
  }

  async getSystemStatus(forceRefresh = false): Promise<SystemStatusSummary> {
    if (!forceRefresh && this.systemStatusCache) {
      return this.systemStatusCache;
    }

    if (this.systemStatusPromise) {
      return this.systemStatusPromise;
    }

    this.systemStatusPromise = (async () => {
      try {
        const [ffmpegInstalled, uvrInstalled, uvrCudaReady, gpuName, fasterWhisperReady, clearVoiceReady, serReady] = await Promise.all([
          this.checkFFmpeg(),
          this.checkUvrInstalled(),
          this.checkUvrCudaReady(),
          this.detectNvidiaGpu(),
          this.checkPythonDependency('faster_whisper'),
          this.checkPythonDependency('clearvoice'),
          this.checkPythonDependency('funasr')
        ]);
        this.systemStatusCache = {
          ffmpegInstalled,
          uvrInstalled,
          uvrCudaReady,
          gpuName,
          fasterWhisperReady,
          clearVoiceReady,
          serReady,
          systemStatusChecked: true
        };
        return this.systemStatusCache;
      } finally {
        this.systemStatusPromise = null;
      }
    })();

    return this.systemStatusPromise;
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
    const openRouterModel = ConfigService.resolveOpenRouterModel();
    const openRouterTtsModel =
      ConfigService.get('openRouterTtsModel') || 'openai/gpt-4o-mini-tts-2025-12-15';
    const openRouterTtsVoice = ConfigService.get('openRouterTtsVoice') || '';
    const openRouterTtsInstructions = ConfigService.get('openRouterTtsInstructions') || '';
    const uvrModel = ConfigService.get('uvrModel') || 'UVR-MDX-NET-Inst_HQ_3.onnx';
    const hasGptToken = gptToken.trim().length > 0;
    const hasOpenRouterToken = openRouterToken.trim().length > 0;
    const cached = this.systemStatusCache;
    const ffmpegInstalled = cached?.ffmpegInstalled ?? false;
    const uvrInstalled = cached?.uvrInstalled ?? false;
    const uvrCudaReady = cached?.uvrCudaReady ?? false;
    const gpuName = cached?.gpuName ?? '';
    const storedUseGpu = ConfigService.get('useGpu');
    const useGpu = storedUseGpu !== undefined ? storedUseGpu : Boolean(gpuName);

    return {
      uiLanguage: ConfigService.getUiLanguage(),
      videosDirectory,
      aiProvider,
      ttsProvider,
      hasGptToken,
      maskedGptToken: this.maskToken(gptToken),
      hasOpenRouterToken,
      maskedOpenRouterToken: this.maskToken(openRouterToken),
      openRouterModel,
      openRouterTaskModels: ConfigService.getOpenRouterTaskModels(),
      openRouterTtsModel,
      openRouterTtsVoice,
      openRouterTtsInstructions,
      uvrModel,
      uvrInstalled,
      uvrCudaReady,
      fasterWhisperReady: cached?.fasterWhisperReady ?? false,
      clearVoiceReady: cached?.clearVoiceReady ?? false,
      serReady: cached?.serReady ?? false,
      useGpu,
      gpuName,
      ffmpegInstalled,
      systemStatusChecked: Boolean(cached),
      studioSettings: ConfigService.getStudioSettings()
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
