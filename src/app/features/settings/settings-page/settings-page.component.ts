import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matArrowBack,
  matCheckCircle,
  matError,
  matFolderOpen,
  matRefresh,
  matVisibility,
  matVisibilityOff
} from '@ng-icons/material-icons/baseline';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import {
  AiProvider,
  AppConfigSummary,
  OPENROUTER_MODELS,
  OPENROUTER_TTS_MODELS,
  OpenRouterTtsModelInfo,
  UVR_MODELS
} from '../../../core/models/workspace.models';

@Component({
  selector: 'app-settings-page',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, NgIcon],
  providers: [
    provideIcons({
      matArrowBack,
      matCheckCircle,
      matError,
      matFolderOpen,
      matRefresh,
      matVisibility,
      matVisibilityOff
    })
  ],
  templateUrl: './settings-page.component.html',
  styleUrl: './settings-page.component.css'
})
export class SettingsPageComponent implements OnInit {
  private bridge = inject(ElectronBridgeService);

  readonly config = signal<AppConfigSummary | null>(null);
  readonly isLoading = signal<boolean>(true);
  readonly showTokenInput = signal<boolean>(false);
  readonly showOpenRouterTokenInput = signal<boolean>(false);
  readonly feedback = signal<string>('');
  readonly errorFeedback = signal<string>('');
  readonly openRouterModels = OPENROUTER_MODELS;
  readonly openRouterTtsModels = OPENROUTER_TTS_MODELS;
  readonly uvrModels = UVR_MODELS;
  readonly liveTtsModels = signal<OpenRouterTtsModelInfo[]>([]);
  readonly isLoadingVoices = signal<boolean>(false);
  readonly isInstallingUvr = signal<boolean>(false);
  readonly uvrInstallStatus = signal<string>('');
  readonly uvrInstallError = signal<string>('');

  readonly activeModelVoices = computed<string[]>(() => {
    const activeId = (this.config()?.openRouterTtsModel || this.openRouterTtsModelInput).trim();
    const found = this.liveTtsModels().find((m) => m.id === activeId);
    return found?.supportedVoices ?? [];
  });

  newToken = '';
  newOpenRouterToken = '';
  openRouterModelInput = 'openai/gpt-4o-mini';
  openRouterTtsModelInput = 'openai/gpt-4o-mini-tts-2025-12-15';
  openRouterTtsVoiceInput = '';
  openRouterTtsInstructionsInput = '';

  async ngOnInit(): Promise<void> {
    await this.loadConfig();
    this.loadLiveTtsModels();
  }

  async loadConfig(): Promise<void> {
    this.isLoading.set(true);
    try {
      const cfg = await this.bridge.getConfig();
      this.config.set(cfg);
      this.openRouterModelInput = cfg.openRouterModel || 'openai/gpt-4o-mini';
      this.openRouterTtsModelInput = cfg.openRouterTtsModel || 'openai/gpt-4o-mini-tts-2025-12-15';
      this.openRouterTtsVoiceInput = cfg.openRouterTtsVoice || '';
      this.openRouterTtsInstructionsInput = cfg.openRouterTtsInstructions || '';
    } finally {
      this.isLoading.set(false);
    }
  }

  async loadLiveTtsModels(): Promise<void> {
    this.isLoadingVoices.set(true);
    try {
      const models = await this.bridge.getOpenRouterTtsModels();
      this.liveTtsModels.set(models);
    } catch {
      // Non-blocking: user can still enter any voice/reference ID manually
    } finally {
      this.isLoadingVoices.set(false);
    }
  }

  async changeDirectory(): Promise<void> {
    const dir = await this.bridge.selectDirectory();
    if (dir && dir !== '-1') {
      await this.loadConfig();
      this.showFeedback('Çalışma klasörü güncellendi.');
    }
  }

  async selectProvider(provider: AiProvider): Promise<void> {
    await this.bridge.setAiProvider(provider);
    await this.loadConfig();
    this.showFeedback(
      provider === 'openrouter'
        ? 'Çeviri sağlayıcısı OpenRouter olarak ayarlandı.'
        : 'Çeviri sağlayıcısı OpenAI olarak ayarlandı.'
    );
  }

  async selectTtsProvider(provider: AiProvider): Promise<void> {
    await this.bridge.setTtsProvider(provider);
    await this.loadConfig();
    this.showFeedback(
      provider === 'openrouter'
        ? 'Dublaj (TTS) sağlayıcısı OpenRouter olarak ayarlandı.'
        : 'Dublaj (TTS) sağlayıcısı OpenAI olarak ayarlandı.'
    );
  }

  async saveToken(): Promise<void> {
    const trimmed = this.newToken.trim();
    if (!trimmed) return;
    if (!/^[\x21-\x7E]+$/.test(trimmed)) {
      this.showError('OpenAI API anahtarı geçersiz karakter içeriyor. Lütfen yalnızca ASCII "sk-..." anahtarını yapıştırın.');
      return;
    }
    await this.bridge.setGptToken(trimmed);
    this.newToken = '';
    await this.loadConfig();
    this.showFeedback('OpenAI API anahtarı kaydedildi.');
  }

  async saveOpenRouterToken(): Promise<void> {
    const trimmed = this.newOpenRouterToken.trim();
    if (!trimmed) return;
    if (!/^[\x21-\x7E]+$/.test(trimmed)) {
      this.showError('OpenRouter API anahtarı geçersiz karakter içeriyor. Lütfen geçerli "sk-or-v1-..." anahtarını yapıştırın.');
      return;
    }
    await this.bridge.setOpenRouterToken(trimmed);
    this.newOpenRouterToken = '';
    await this.loadConfig();
    this.showFeedback('OpenRouter API anahtarı kaydedildi.');
  }

  async saveOpenRouterModel(model?: string): Promise<void> {
    const target = (model ?? this.openRouterModelInput).trim();
    if (!target) return;
    this.openRouterModelInput = target;
    await this.bridge.setOpenRouterModel(target);
    await this.loadConfig();
    this.showFeedback(`OpenRouter çeviri modeli güncellendi: ${target}`);
  }

  async saveOpenRouterTtsModel(model?: string): Promise<void> {
    const target = (model ?? this.openRouterTtsModelInput).trim();
    if (!target) return;
    this.openRouterTtsModelInput = target;
    await this.bridge.setOpenRouterTtsModel(target);
    await this.loadConfig();

    const preset = this.openRouterTtsModels.find((m) => m.id === target);
    const liveMatch = this.liveTtsModels().find((m) => m.id === target);
    const suggestedVoice =
      preset?.defaultVoice ||
      (liveMatch && liveMatch.supportedVoices.length > 0 ? liveMatch.supportedVoices[0] : '');

    if (suggestedVoice) {
      this.openRouterTtsVoiceInput = suggestedVoice;
      await this.bridge.setOpenRouterTtsVoice(suggestedVoice);
      await this.loadConfig();
    }

    this.showFeedback(`OpenRouter dublaj (TTS) modeli güncellendi: ${target}`);
  }

  async saveOpenRouterTtsVoice(voice?: string): Promise<void> {
    const target = (voice ?? this.openRouterTtsVoiceInput).trim();
    this.openRouterTtsVoiceInput = target;
    await this.bridge.setOpenRouterTtsVoice(target);
    await this.loadConfig();
    this.showFeedback(
      target
        ? `OpenRouter TTS Voice ID kaydedildi: ${target}`
        : 'OpenRouter TTS Voice ID temizlendi.'
    );
  }

  async saveOpenRouterTtsInstructions(): Promise<void> {
    const target = this.openRouterTtsInstructionsInput.trim();
    this.openRouterTtsInstructionsInput = target;
    await this.bridge.setOpenRouterTtsInstructions(target);
    await this.loadConfig();
    this.showFeedback(
      target ? 'TTS konuşma stili (instructions) kaydedildi.' : 'TTS konuşma stili temizlendi.'
    );
  }

  async saveUvrModel(model: string): Promise<void> {
    await this.bridge.setUvrModel(model);
    await this.loadConfig();
    this.showFeedback(`UVR modeli güncellendi: ${model}`);
  }

  async toggleGpu(): Promise<void> {
    const next = !this.config()?.useGpu;
    await this.bridge.setUseGpu(next);
    await this.loadConfig();
    this.showFeedback(
      next
        ? 'GPU hızlandırma (CUDA & NVENC) etkinleştirildi.'
        : 'GPU hızlandırma kapatıldı (CPU modu).'
    );
  }

  async installUvr(gpu = false): Promise<void> {
    if (this.isInstallingUvr()) return;
    this.isInstallingUvr.set(true);
    this.uvrInstallError.set('');
    this.uvrInstallStatus.set(
      gpu
        ? 'PyTorch CUDA (~2.5 GB) ve UVR GPU paketleri indiriliyor... Bu işlem birkaç dakika sürebilir.'
        : 'UVR CPU paketleri kuruluyor...'
    );
    try {
      const res = await this.bridge.installUvrCli(gpu);
      await this.loadConfig();
      if (res.ok) {
        this.uvrInstallStatus.set(res.message);
        this.showFeedback(res.message);
      } else {
        this.uvrInstallStatus.set('');
        this.uvrInstallError.set(res.message);
        this.showError(res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'UVR kurulumu başarısız oldu.';
      this.uvrInstallStatus.set('');
      this.uvrInstallError.set(msg);
      this.showError(msg);
    } finally {
      this.isInstallingUvr.set(false);
    }
  }

  private showFeedback(msg: string): void {
    this.errorFeedback.set('');
    this.feedback.set(msg);
    setTimeout(() => {
      if (this.feedback() === msg) {
        this.feedback.set('');
      }
    }, 3500);
  }

  private showError(msg: string): void {
    this.feedback.set('');
    this.errorFeedback.set(msg);
    setTimeout(() => {
      if (this.errorFeedback() === msg) {
        this.errorFeedback.set('');
      }
    }, 5000);
  }
}
