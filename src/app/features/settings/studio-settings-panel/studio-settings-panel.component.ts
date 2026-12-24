import { I18nService } from '../../../core/services/i18n.service';
import { TranslatePipe } from '@ngx-translate/core';
import { CommonModule } from '@angular/common';
import { Component, computed, effect, inject, input, model, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ASR_VERIFICATION_MODES, DEFAULT_STT_SETTINGS, FALLBACK_OPENROUTER_STT_MODELS, STT_ENGINES, STT_MODELS, detectStudioPreset } from '../../../../../shared/studio-presets';
import {
  PartialStudioSettings,
  StudioSettings,
  StudioSettingsSection
} from '../../../core/models/workspace.models';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';

const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
  uvr: {
    autoVocalSnap: true,
    mode: 'selective',
    karaokePass: 'off',
    karaokeModel: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt',
    snapLeadPaddingMs: 50,
    snapTailPaddingMs: 100,
    snapMinSafeDurationSec: 0.45,
    snapMinCharsPerSec: 22
  },
  rag: {
    contextMode: 'auto',
    episodeTokenBudget: 19000,
    enablePromptCache: true,
    clusterMaxGapChunks: 15,
    clusterMinProbeVotes: 2
  },
  speaker: {
    camMode: 'full',
    voiceprintScope: 'project',
    overlapSeparation: 'off',
    audioSource: 'uvr-vocal',
    distanceThreshold: 0.5,
    autoDuckOverlap: true,
    overlapDuckLevel: 0.45,
    namedCollisionGuard: false
  },
  diarization: { includeSpeakerReason: true, autoSplitDualVoice: false },
  translation: {
    charsPerSecTarget: 13.5,
    translateBatchSize: 40,
    analyzeBatchSize: 30,
    translateTemperature: 0.35,
    analyzeTemperature: 0.2,
    shortenTemperature: 0.3
  },
  dubbing: {
    ttsRefSource: 'uvr-vocal',
    ttsRefClipCount: 3,
    ttsRefMode: 'fixed',
    sendInstructionsWithRef: true,
    autoForceInstructionsShortRef: true,
    voiceConsistencyCheck: true,
    ...DEFAULT_STT_SETTINGS,
    sendRefTranscriptText: true,
    maxTtsSpeed: 1.42,
    adjacentFadeMs: 140,
    refMinVolumeDb: -31,
    normalizeRefLufs: true,
    llmTraceMode: 'full'
  }
};

interface StudioTabItem {
  id: StudioSettingsSection;
  label: string;
}

const STUDIO_TABS: readonly StudioTabItem[] = [
  { id: 'uvr', label: 'studioSettings.tabs.uvr' },
  { id: 'rag', label: 'studioSettings.tabs.rag' },
  { id: 'speaker', label: 'studioSettings.tabs.speaker' },
  { id: 'translation', label: 'studioSettings.tabs.translation' },
  { id: 'dubbing', label: 'studioSettings.tabs.dubbing' }
];

const ADVANCED_KEYS: Record<StudioSettingsSection, readonly string[]> = {
  uvr: ['snapLeadPaddingMs', 'snapTailPaddingMs', 'snapMinSafeDurationSec', 'snapMinCharsPerSec'],
  rag: ['clusterMaxGapChunks', 'clusterMinProbeVotes'],
  speaker: ['distanceThreshold', 'namedCollisionGuard'],
  diarization: [],
  translation: ['translateTemperature', 'analyzeTemperature', 'shortenTemperature'],
  dubbing: ['adjacentFadeMs', 'refMinVolumeDb', 'normalizeRefLufs', 'llmTraceMode']
};

function valuesDiffer(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) > 1e-6;
  }
  return a !== b;
}

@Component({
  selector: 'app-studio-settings-panel',
  standalone: true,
  imports: [TranslatePipe, CommonModule, FormsModule],
  templateUrl: './studio-settings-panel.component.html'
})
export class StudioSettingsPanelComponent {
  readonly i18n = inject(I18nService);
  private bridge = inject(ElectronBridgeService);

  readonly openGeneral = output<void>();
  readonly feedback = output<string>();
  readonly errorFeedback = output<string>();

  readonly tabs = STUDIO_TABS;
  readonly overlapSeparationOptions = [
    { id: 'off', label: 'common.off' },
    { id: 'mossformer2', label: 'studioSettings.options.mossformer2' }
  ] as const;
  readonly uvrModel = input<string>();
  readonly uvrModels = input<readonly { id: string; label: string; badge?: string }[]>([]);
  readonly uvrModelChange = output<string>();

  readonly activeTab = signal<StudioSettingsSection>('uvr');
  readonly asrVerificationModes = ASR_VERIFICATION_MODES;
  readonly sttEngines = STT_ENGINES;
  readonly sttModels = STT_MODELS;
  readonly openRouterSttModels = signal<readonly string[]>(FALLBACK_OPENROUTER_STT_MODELS);
  readonly advancedOpen = signal<boolean>(false);
  readonly isApplyingPreset = input(false);
  readonly isSaving = signal(false);
  readonly savedSettings = model<StudioSettings | null>(null);
  readonly settings = computed(() => this.savedSettings() ?? DEFAULT_STUDIO_SETTINGS);
  private readonly showOpenRouterSttModels = computed(
    () => this.activeTab() === 'dubbing' && this.settings().dubbing.sttEngine === 'openrouter'
  );
  readonly activePresetLabel = computed(() => {
    const settings = this.savedSettings();
    if (!settings) return null;
    const preset = detectStudioPreset(settings);
    return preset === 'custom' ? 'common.custom' : 'studioSettings.presets.' + preset + '.label';
  });

  readonly sectionModifiedCounts = computed<Record<StudioSettingsSection, number>>(() => {
    const current = this.settings();
    const counts = {} as Record<StudioSettingsSection, number>;
    for (const tab of this.tabs) {
      const sec = tab.id;
      const curSec = current[sec] as unknown as Record<string, unknown>;
      const defSec = DEFAULT_STUDIO_SETTINGS[sec] as unknown as Record<string, unknown>;
      counts[sec] = Object.keys(defSec).filter((k) => valuesDiffer(curSec[k], defSec[k])).length;
    }
    counts.diarization =
      Number(this.isFieldModified('diarization', 'includeSpeakerReason')) +
      Number(this.isFieldModified('diarization', 'autoSplitDualVoice'));
    counts.speaker += counts.diarization;
    return counts;
  });

  readonly totalModifiedCount = computed<number>(() => {
    const counts = this.sectionModifiedCounts();
    return this.tabs.reduce((sum, tab) => sum + counts[tab.id], 0);
  });

  readonly activeSectionModifiedCount = computed<number>(
    () => this.sectionModifiedCounts()[this.activeTab()]
  );

  readonly activeAdvancedModifiedCount = computed<number>(() => {
    const sec = this.activeTab();
    const curSec = this.settings()[sec] as unknown as Record<string, unknown>;
    const defSec = DEFAULT_STUDIO_SETTINGS[sec] as unknown as Record<string, unknown>;
    return ADVANCED_KEYS[sec].filter((k) => valuesDiffer(curSec[k], defSec[k])).length;
  });

  constructor() {
    effect((onCleanup) => {
      if (!this.showOpenRouterSttModels()) return;
      let active = true;
      onCleanup(() => { active = false; });
      void this.bridge.getOpenRouterSttModels().then((models) => {
        if (active) this.openRouterSttModels.set(models);
      });
    });
  }

  async saveOpenRouterSttModel(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const value = input.value.trim() || DEFAULT_STT_SETTINGS.openrouterSttModel;
    await this.updateField('dubbing', 'openrouterSttModel', value, 'studioSettings.openRouterSttModel');
    input.value = this.settings().dubbing.openrouterSttModel;
  }

  selectTab(tabId: StudioSettingsSection): void {
    this.activeTab.set(tabId);
    this.advancedOpen.set(false);
  }

  toggleAdvanced(): void {
    this.advancedOpen.set(!this.advancedOpen());
  }

  isFieldModified<S extends StudioSettingsSection>(section: S, key: keyof StudioSettings[S]): boolean {
    return valuesDiffer(this.settings()[section][key], DEFAULT_STUDIO_SETTINGS[section][key]);
  }

  async updateField<S extends StudioSettingsSection, K extends keyof StudioSettings[S]>(
    section: S,
    key: K,
    value: StudioSettings[S][K],
    label?: string
  ): Promise<void> {
    if (!this.savedSettings() || this.isApplyingPreset() || this.isSaving()) return;
    const currentVal = this.settings()[section][key];
    if (!valuesDiffer(currentVal, value)) return;

    this.isSaving.set(true);
    try {
      const partial: PartialStudioSettings = {
        [section]: { [key]: value }
      };
      const updated = await this.bridge.setStudioSettings(partial);
      this.savedSettings.set(updated);
      this.feedback.emit(label ? this.i18n.instant('studioSettings.feedback.updated', { label: this.i18n.instant(label) }) : this.i18n.instant('studioSettings.feedback.studioSettingSaved'));
    } catch (err) {
      console.error(err);
      const msg = this.i18n.instant('studioSettings.feedback.couldNotSaveTheStudioSetting');
      this.errorFeedback.emit(msg);
    } finally {
      this.isSaving.set(false);
    }
  }

  async onNumericChange<S extends StudioSettingsSection, K extends keyof StudioSettings[S]>(
    section: S,
    key: K,
    event: Event,
    min: number,
    max: number,
    integer = false,
    scale = 1,
    label?: string
  ): Promise<void> {
    const input = event.target as HTMLInputElement;
    const raw = Number(input.value);
    if (!Number.isFinite(raw)) {
      const fallback = Number(this.settings()[section][key]) * scale;
      input.value = String(integer ? Math.round(fallback) : fallback);
      return;
    }
    const clampedDisplay = Math.min(max, Math.max(min, raw));
    const finalDisplay = integer ? Math.round(clampedDisplay) : Math.round(clampedDisplay * 1000) / 1000;
    input.value = String(finalDisplay);

    const stored =
      scale === 1 ? finalDisplay : Math.round((finalDisplay / scale) * 1000) / 1000;
    await this.updateField(section, key, stored as StudioSettings[S][K], label);
  }

  onEnterBlur(event: Event): void {
    (event.target as HTMLInputElement).blur();
  }

  async resetSection(section: StudioSettingsSection): Promise<void> {
    if (this.isApplyingPreset() || this.isSaving()) return;
    if (this.sectionModifiedCounts()[section] === 0) return;
    this.isSaving.set(true);
    try {
      const updated = await this.bridge.resetStudioSettings(section);
      this.savedSettings.set(updated);
      const tabLabel = this.i18n.instant(this.tabs.find((tab) => tab.id === section)?.label ?? section);
      this.feedback.emit(this.i18n.instant('studioSettings.feedback.settingsResetToDefaults', { tabLabel }));
    } catch (err) {
      console.error(err);
      const msg = this.i18n.instant('studioSettings.feedback.couldNotResetTheGroupSettings');
      this.errorFeedback.emit(msg);
    } finally {
      this.isSaving.set(false);
    }
  }

  async resetAll(): Promise<void> {
    if (this.isApplyingPreset() || this.isSaving()) return;
    if (this.totalModifiedCount() === 0) return;
    this.isSaving.set(true);
    try {
      const updated = await this.bridge.resetStudioSettings();
      this.savedSettings.set(updated);
      this.feedback.emit(this.i18n.instant('studioSettings.feedback.allStudioSettingsResetToDefaults'));
    } catch (err) {
      console.error(err);
      const msg = this.i18n.instant('studioSettings.feedback.couldNotResetStudioSettings');
      this.errorFeedback.emit(msg);
    } finally {
      this.isSaving.set(false);
    }
  }

  formatPercent(ratio: number): number {
    return Math.round(ratio * 100);
  }
}
