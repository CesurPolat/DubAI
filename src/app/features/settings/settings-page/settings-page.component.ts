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
  STUDIO_PRESETS,
  STUDIO_PRESET_IDS,
  STUDIO_PRESET_META,
  detectStudioPreset,
  type StudioPresetId
} from '../../../../../shared/studio-presets';
import type { TranslationRule } from '../../../../../electron/services/config.service';
import {
  AiProvider,
  AppConfigSummary,
  LlmTaskKey,
  OPENROUTER_MODELS,
  OPENROUTER_TTS_MODELS,
  OpenRouterLlmModelInfo,
  OpenRouterTtsModelInfo,
  StudioSettings,
  UVR_MODELS
} from '../../../core/models/workspace.models';
import { StudioSettingsPanelComponent } from '../studio-settings-panel/studio-settings-panel.component';

const LLM_RECOMMENDATIONS = [
  { id: 'google/gemini-2.5-flash', label: 'Dengeli' },
  { id: 'google/gemini-2.5-flash-lite', label: 'Ekonomik' },
  { id: 'openai/gpt-4o-mini', label: 'Stabil' }
];

const TTS_RECOMMENDATIONS = [
  { id: 'fish-audio/s3-pro:free', label: 'Ücretsiz · Ref' },
  { id: 'fish-audio/drama-3', label: 'Doğal · Ref' },
  { id: 'qwen/qwen-audio-3.1-tts-next', label: 'Stabil · Ref' }
];

const UVR_RECOMMENDATION_BADGES: Partial<Record<string, string>> = {
  'model_bs_roformer_ep_317_sdr_12.9755.ckpt': '⭐ En Temiz',
  'UVR-MDX-NET-Inst_HQ_3.onnx': '⚡ Hızlı'
};

function availableRecommendations(
  candidates: readonly { id: string; label: string }[],
  liveModels: readonly { id: string }[]
) {
  return liveModels.length
    ? candidates.filter((candidate) => liveModels.some((model) => model.id === candidate.id))
    : candidates;
}

@Component({
  selector: 'app-settings-page',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, NgIcon, StudioSettingsPanelComponent],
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
  readonly activeSection = signal<'general' | 'ai' | 'studio' | 'rules' | 'system'>('general');
  readonly studioSettings = signal<StudioSettings | null>(null);
  readonly isApplyingPreset = signal(false);
  readonly presetIds = STUDIO_PRESET_IDS;
  readonly presets = STUDIO_PRESET_META;
  readonly activePreset = computed(() => {
    const settings = this.studioSettings();
    return settings ? detectStudioPreset(settings) : null;
  });
  readonly isCheckingSystem = signal<boolean>(false);
  readonly showTokenInput = signal<boolean>(false);
  readonly showOpenRouterTokenInput = signal<boolean>(false);
  readonly feedback = signal<string>('');
  readonly errorFeedback = signal<string>('');
  readonly openRouterModels = OPENROUTER_MODELS;
  readonly openRouterTtsModels = OPENROUTER_TTS_MODELS;
  readonly uvrModels = UVR_MODELS.map((model) => ({
    ...model,
    badge: UVR_RECOMMENDATION_BADGES[model.id]
  }));
  readonly activeUvrModelLabel = computed(() => {
    const model = this.config()?.uvrModel;
    return this.uvrModels.find((option) => option.id === model)?.label || model || '—';
  });
  readonly liveLlmModels = signal<OpenRouterLlmModelInfo[]>([]);
  readonly isLoadingLlms = signal<boolean>(false);
  readonly activeLlmPickerTarget = signal<'default' | LlmTaskKey | null>(null);
  readonly llmPickerOpen = computed<boolean>(() => this.activeLlmPickerTarget() !== null);
  readonly taskModelsOpen = signal<boolean>(false);
  readonly llmModelFilter = signal<'all' | 'free' | 'google' | 'openai' | 'anthropic' | 'deepseek'>('all');
  readonly llmModelSearch = signal<string>('');

  readonly llmTaskRows: Array<{
    key: LlmTaskKey;
    label: string;
    hint: string;
    defaultLabel: string;
  }> = [
    { key: 'translate', label: 'Çeviri', hint: '3 Çevir adımı', defaultLabel: 'Varsayılanı kullan' },
    { key: 'analyze', label: 'Karakter & Tonlama', hint: '2 Sesler analizi', defaultLabel: 'Varsayılanı kullan' },
    { key: 'shorten', label: 'AI Kısalt', hint: 'kesilen replik kısaltma', defaultLabel: 'Varsayılanı kullan' },
    { key: 'embedding', label: 'LN RAG Embedding', hint: 'varsayılan: openai/text-embedding-3-small', defaultLabel: 'openai/text-embedding-3-small' }
  ];

  readonly liveTtsModels = signal<OpenRouterTtsModelInfo[]>([]);
  readonly recommendedLlmModels = computed(() => availableRecommendations(LLM_RECOMMENDATIONS, this.liveLlmModels()));
  readonly recommendedTtsModels = computed(() => availableRecommendations(TTS_RECOMMENDATIONS, this.liveTtsModels()));
  readonly isLoadingVoices = signal<boolean>(false);
  readonly ttsPickerOpen = signal<boolean>(false);
  readonly ttsModelFilter = signal<'all' | 'clone' | 'free'>('all');
  readonly ttsModelSearch = signal<string>('');
  readonly isInstallingUvr = signal<boolean>(false);
  readonly uvrInstallStatus = signal<string>('');
  readonly uvrInstallError = signal<string>('');

  readonly translationRules = signal<TranslationRule[]>([]);
  readonly expandedRuleId = signal<string | null>(null);
  readonly addingRule = signal<boolean>(false);
  newRuleTitle = '';
  newRuleDescription = '';
  newRulePrompt = '';

  readonly enabledRulesCount = computed<number>(
    () => this.translationRules().filter((r) => r.enabled).length
  );

  readonly filteredLlmModels = computed<OpenRouterLlmModelInfo[]>(() => {
    const live = this.liveLlmModels();
    const base: OpenRouterLlmModelInfo[] =
      live.length > 0
        ? live
        : this.openRouterModels.map((m) => ({
            id: m.id,
            name: m.label,
            provider: m.id.split('/')[0] || 'other',
            contextLength: 0,
            promptPricePerM: null,
            isFree: m.id.includes(':free')
          }));

    const filter = this.llmModelFilter();
    const q = this.llmModelSearch().trim().toLowerCase();
    return base.filter((m) => {
      if (filter === 'free' && !m.isFree) return false;
      if (filter !== 'all' && filter !== 'free' && m.provider.toLowerCase() !== filter) return false;
      if (q && !`${m.id} ${m.name}`.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  readonly visibleLlmModels = computed<OpenRouterLlmModelInfo[]>(() =>
    this.filteredLlmModels().slice(0, 40)
  );

  readonly activeLiveLlmModel = computed<OpenRouterLlmModelInfo | null>(() => {
    const activeId = (this.config()?.openRouterModel || this.openRouterModelInput).trim();
    return this.liveLlmModels().find((m) => m.id === activeId) ?? null;
  });

  readonly activeTaskOverridesCount = computed<number>(() => {
    const map = this.config()?.openRouterTaskModels || {};
    return Object.values(map).filter((v) => typeof v === 'string' && v.trim().length > 0).length;
  });

  readonly activePickerSelectedModelId = computed<string>(() => {
    const target = this.activeLlmPickerTarget();
    if (!target || target === 'default') {
      return (this.config()?.openRouterModel || this.openRouterModelInput).trim();
    }
    return this.getTaskModelOverride(target);
  });

  readonly activePickerTargetLabel = computed<string>(() => {
    const target = this.activeLlmPickerTarget();
    if (!target || target === 'default') return '';
    const row = this.llmTaskRows.find((r) => r.key === target);
    return row ? `${row.label} (${row.hint})` : target;
  });

  readonly llmFreeCount = computed<number>(() =>
    this.liveLlmModels().filter((m) => m.isFree).length
  );

  readonly displayTtsModels = computed<OpenRouterTtsModelInfo[]>(() => {
    const live = this.liveTtsModels();
    const base: OpenRouterTtsModelInfo[] =
      live.length > 0
        ? live
        : this.openRouterTtsModels.map((m) => ({
            id: m.id,
            name: m.label,
            supportedVoices: m.defaultVoice ? [m.defaultVoice] : [],
            supportsAudioReference: m.supportsAudioReference,
            maxAudioReferences: m.supportsAudioReference ? 1 : 0,
            isFree: m.isFree
          }));

    const filter = this.ttsModelFilter();
    const q = this.ttsModelSearch().trim().toLowerCase();
    return base.filter((m) => {
      if (filter === 'clone' && !m.supportsAudioReference) return false;
      if (filter === 'free' && !m.isFree) return false;
      if (q && !`${m.id} ${m.name}`.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  readonly cloneModelCount = computed<number>(() => {
    const live = this.liveTtsModels();
    return live.length > 0
      ? live.filter((m) => m.supportsAudioReference).length
      : this.openRouterTtsModels.filter((m) => m.supportsAudioReference).length;
  });

  readonly freeModelCount = computed<number>(() => {
    const live = this.liveTtsModels();
    return live.length > 0
      ? live.filter((m) => m.isFree).length
      : this.openRouterTtsModels.filter((m) => m.isFree).length;
  });

  readonly activeLiveTtsModel = computed<OpenRouterTtsModelInfo | null>(() => {
    const activeId = (this.config()?.openRouterTtsModel || this.openRouterTtsModelInput).trim();
    return this.liveTtsModels().find((m) => m.id === activeId) ?? null;
  });

  readonly activeModelVoices = computed<string[]>(() => {
    return this.activeLiveTtsModel()?.supportedVoices ?? [];
  });

  readonly needsCustomTtsVoiceId = computed<boolean>(() => {
    const activeId = (this.config()?.openRouterTtsModel || this.openRouterTtsModelInput || '')
      .trim()
      .toLowerCase();
    if (!activeId) return false;
    const live = this.activeLiveTtsModel();
    if (live?.supportsAudioReference) return false;
    const preset = this.openRouterTtsModels.find((m) => m.id.toLowerCase() === activeId);
    if (preset?.supportsAudioReference) return false;
    if (activeId.includes('gemini') || activeId.startsWith('openai/')) return false;
    return true;
  });

  newToken = '';
  newOpenRouterToken = '';
  openRouterModelInput = 'openai/gpt-4o-mini';
  openRouterTtsModelInput = 'openai/gpt-4o-mini-tts-2025-12-15';
  openRouterTtsVoiceInput = '';
  openRouterTtsInstructionsInput = '';

  async ngOnInit(): Promise<void> {
    void this.loadStudioSettings();
    await this.loadConfig();
    void this.loadTranslationRules();
    void this.refreshSystemStatus(false);
    void this.loadLiveLlmModels(false);
    void this.loadLiveTtsModels(false);
  }

  private async loadStudioSettings(): Promise<void> {
    try {
      this.studioSettings.set(await this.bridge.getStudioSettings());
    } catch (err) {
      this.showError(err instanceof Error ? err.message : 'Stüdyo ayarları yüklenemedi.');
    }
  }

  async applyPreset(id: StudioPresetId, panelSaving: boolean): Promise<void> {
    if (!this.studioSettings() || this.isApplyingPreset() || panelSaving) return;

    this.isApplyingPreset.set(true);
    try {
      this.studioSettings.set(await this.bridge.setStudioSettings(STUDIO_PRESETS[id]));
      this.showFeedback(`${this.presets[id].label} profili uygulandı (modelleriniz korundu).`);
    } catch (err) {
      this.showError(err instanceof Error ? err.message : 'Stüdyo profili uygulanamadı.');
    } finally {
      this.isApplyingPreset.set(false);
    }
  }

  async refreshSystemStatus(forceRefresh = false): Promise<void> {
    if (!forceRefresh && this.config()?.systemStatusChecked) return;
    this.isCheckingSystem.set(true);
    try {
      const status = await this.bridge.getSystemStatus(forceRefresh);
      this.config.update((prev) => (prev ? { ...prev, ...status } : prev));
    } catch {
      // Non-blocking
    } finally {
      this.isCheckingSystem.set(false);
    }
  }

  async loadTranslationRules(): Promise<void> {
    try {
      const rules = await this.bridge.getTranslationRules();
      this.translationRules.set(rules);
    } catch {
      // ignore
    }
  }

  async toggleTranslationRule(ruleId: string): Promise<void> {
    const next = this.translationRules().map((r) =>
      r.id === ruleId ? { ...r, enabled: !r.enabled } : r
    );
    const saved = await this.bridge.saveTranslationRules(next);
    this.translationRules.set(saved);
    const toggled = saved.find((r) => r.id === ruleId);
    if (toggled) {
      this.showFeedback(`"${toggled.title}" ${toggled.enabled ? 'etkinleştirildi' : 'kapatıldı'}.`);
    }
  }

  toggleRuleEditor(ruleId: string): void {
    this.expandedRuleId.set(this.expandedRuleId() === ruleId ? null : ruleId);
  }

  async saveRuleEdit(ruleId: string, promptText: string): Promise<void> {
    const trimmed = promptText.trim();
    if (!trimmed) {
      this.showError('Kural metni boş olamaz.');
      return;
    }
    const next = this.translationRules().map((r) =>
      r.id === ruleId ? { ...r, promptText: trimmed } : r
    );
    const saved = await this.bridge.saveTranslationRules(next);
    this.translationRules.set(saved);
    this.expandedRuleId.set(null);
    this.showFeedback('Çeviri kuralı güncellendi.');
  }

  async addCustomRule(): Promise<void> {
    const title = this.newRuleTitle.trim();
    const promptText = this.newRulePrompt.trim();
    if (!title || !promptText) {
      this.showError('Kural başlığı ve talimat metni zorunludur.');
      return;
    }
    const newRule: TranslationRule = {
      id: `custom-${Date.now()}`,
      title,
      description: this.newRuleDescription.trim() || 'Özel kullanıcı çeviri kuralı.',
      promptText,
      enabled: true,
      builtIn: false
    };
    const saved = await this.bridge.saveTranslationRules([...this.translationRules(), newRule]);
    this.translationRules.set(saved);
    this.newRuleTitle = '';
    this.newRuleDescription = '';
    this.newRulePrompt = '';
    this.addingRule.set(false);
    this.showFeedback(`Yeni kural eklendi: ${title}`);
  }

  async deleteCustomRule(ruleId: string): Promise<void> {
    const next = this.translationRules().filter((r) => r.id !== ruleId);
    const saved = await this.bridge.saveTranslationRules(next);
    this.translationRules.set(saved);
    if (this.expandedRuleId() === ruleId) this.expandedRuleId.set(null);
    this.showFeedback('Özel kural silindi.');
  }

  async resetRulesToDefault(): Promise<void> {
    const defaults = await this.bridge.resetTranslationRules();
    this.translationRules.set(defaults);
    this.expandedRuleId.set(null);
    this.showFeedback('Çeviri kuralları varsayılana sıfırlandı.');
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

  async loadLiveLlmModels(forceRefresh = false): Promise<void> {
    this.isLoadingLlms.set(true);
    try {
      const models = await this.bridge.getOpenRouterLlmModels(forceRefresh);
      this.liveLlmModels.set(models);
    } catch {
      // Non-blocking: user can still enter any model ID manually
    } finally {
      this.isLoadingLlms.set(false);
    }
  }

  getTaskModelOverride(task: LlmTaskKey): string {
    return this.config()?.openRouterTaskModels?.[task] || '';
  }

  toggleLlmPicker(): void {
    const next = this.activeLlmPickerTarget() === 'default' ? null : 'default';
    this.activeLlmPickerTarget.set(next);
    if (next !== null) {
      this.ttsPickerOpen.set(false);
      this.openRouterModelInput = this.config()?.openRouterModel || 'openai/gpt-4o-mini';
    }
  }

  openTaskLlmPicker(task: LlmTaskKey): void {
    const next = this.activeLlmPickerTarget() === task ? null : task;
    this.activeLlmPickerTarget.set(next);
    if (next !== null) {
      this.ttsPickerOpen.set(false);
      this.openRouterModelInput = this.getTaskModelOverride(task) || '';
    }
  }

  toggleTtsPicker(): void {
    const next = !this.ttsPickerOpen();
    this.ttsPickerOpen.set(next);
    if (next) this.activeLlmPickerTarget.set(null);
  }

  formatContextLength(ctx: number): string {
    if (!ctx || ctx <= 0) return '';
    if (ctx >= 1_000_000) return `${(ctx / 1_000_000).toFixed(ctx % 1_000_000 === 0 ? 0 : 1)}M`;
    if (ctx >= 1_000) return `${Math.round(ctx / 1_000)}K`;
    return String(ctx);
  }

  async loadLiveTtsModels(forceRefresh = false): Promise<void> {
    this.isLoadingVoices.set(true);
    try {
      const models = await this.bridge.getOpenRouterTtsModels(forceRefresh);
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

  async saveOpenRouterModel(
    model?: string,
    pickerTarget = this.activeLlmPickerTarget() ?? 'default'
  ): Promise<void> {
    const targetModel = (model ?? this.openRouterModelInput).trim();
    if (!targetModel) return;

    if (pickerTarget === 'default') {
      this.openRouterModelInput = targetModel;
      await this.bridge.setOpenRouterModel(targetModel);
      await this.loadConfig();
      this.activeLlmPickerTarget.set(null);
      this.showFeedback(`OpenRouter çeviri modeli güncellendi: ${targetModel}`);
      return;
    }

    await this.bridge.setOpenRouterTaskModels({ [pickerTarget]: targetModel });
    await this.loadConfig();
    this.activeLlmPickerTarget.set(null);
    const taskLabel = this.llmTaskRows.find((r) => r.key === pickerTarget)?.label || pickerTarget;
    this.showFeedback(`${taskLabel} modeli güncellendi: ${targetModel}`);
  }

  async clearTaskModel(task: LlmTaskKey): Promise<void> {
    await this.bridge.setOpenRouterTaskModels({ [task]: '' });
    await this.loadConfig();
    if (this.activeLlmPickerTarget() === task) {
      this.activeLlmPickerTarget.set(null);
    }
    const taskLabel = this.llmTaskRows.find((r) => r.key === task)?.label || task;
    this.showFeedback(`${taskLabel} modeli varsayılana döndürüldü.`);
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
    } else if (liveMatch?.supportsAudioReference) {
      // Stateless reference-audio cloning model: clear stale voice IDs like 'Zephyr'
      this.openRouterTtsVoiceInput = '';
      await this.bridge.setOpenRouterTtsVoice('');
      await this.loadConfig();
    }

    this.ttsPickerOpen.set(false);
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
      await this.refreshSystemStatus(true);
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

  onStudioSettingsFeedback(msg: string): void {
    this.showFeedback(msg);
  }

  onStudioSettingsError(msg: string): void {
    this.showError(msg);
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
