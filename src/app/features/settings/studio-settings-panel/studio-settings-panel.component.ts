import { CommonModule } from '@angular/common';
import { Component, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { STUDIO_PRESETS, detectStudioPreset, type StudioPresetId } from '../../../../../shared/studio-presets';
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
  { id: 'uvr', label: 'UVR & SRT' },
  { id: 'rag', label: 'LN & RAG' },
  { id: 'speaker', label: 'Ses & Karakter' },
  { id: 'translation', label: 'Çeviri & Süre' },
  { id: 'dubbing', label: 'Dublaj & İz' }
];

const STUDIO_PRESET_OPTIONS: Record<StudioPresetId, { label: string; subtitle: string }> = {
  fast: { label: '⚡ Hızlı / Taslak', subtitle: '10K RAG · CAM++ İpucu · 2 Ref' },
  balanced: { label: '🎬 Dengeli', subtitle: '19K RAG · Tam CAM++ · 3 Ref' },
  studio: { label: '💎 Stüdyo Maksimum', subtitle: '30K RAG · 2. Pas Karaoke · MossFormer2 · Seri Voiceprint' }
};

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

function cloneDefaultSettings(): StudioSettings {
  return {
    uvr: { ...DEFAULT_STUDIO_SETTINGS.uvr },
    rag: { ...DEFAULT_STUDIO_SETTINGS.rag },
    speaker: { ...DEFAULT_STUDIO_SETTINGS.speaker },
    diarization: { ...DEFAULT_STUDIO_SETTINGS.diarization },
    translation: { ...DEFAULT_STUDIO_SETTINGS.translation },
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing }
  };
}

@Component({
  selector: 'app-studio-settings-panel',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './studio-settings-panel.component.html'
})
export class StudioSettingsPanelComponent implements OnInit {
  private bridge = inject(ElectronBridgeService);

  readonly feedback = output<string>();
  readonly errorFeedback = output<string>();

  readonly tabs = STUDIO_TABS;
  readonly overlapSeparationOptions = [
    { id: 'off', label: 'Kapalı' },
    { id: 'mossformer2', label: 'MossFormer2 (16kHz)' }
  ] as const;
  readonly uvrModel = input<string>();
  readonly uvrModels = input<readonly { id: string; label: string; badge?: string }[]>([]);
  readonly uvrModelChange = output<string>();

  readonly activeTab = signal<StudioSettingsSection>('uvr');
  readonly advancedOpen = signal<boolean>(false);
  readonly isLoading = signal<boolean>(true);
  readonly isSaving = signal<boolean>(false);
  readonly settings = signal<StudioSettings>(cloneDefaultSettings());
  readonly presets = STUDIO_PRESET_OPTIONS;
  readonly presetIds: readonly StudioPresetId[] = ['fast', 'balanced', 'studio'];
  readonly activePreset = computed(() => detectStudioPreset(this.settings()));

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

  async ngOnInit(): Promise<void> {
    await this.loadSettings();
  }

  async loadSettings(): Promise<void> {
    this.isLoading.set(true);
    try {
      const loaded = await this.bridge.getStudioSettings();
      this.settings.set(loaded);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Stüdyo ayarları yüklenemedi.';
      this.errorFeedback.emit(msg);
    } finally {
      this.isLoading.set(false);
    }
  }

  async applyPreset(presetId: StudioPresetId): Promise<void> {
    if (this.isLoading() || this.isSaving()) return;

    this.isSaving.set(true);
    try {
      const updated = await this.bridge.setStudioSettings(STUDIO_PRESETS[presetId]);
      this.settings.set(updated);
      this.feedback.emit(`${this.presets[presetId].label} profili uygulandı (modelleriniz korundu).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Stüdyo profili uygulanamadı.';
      this.errorFeedback.emit(msg);
    } finally {
      this.isSaving.set(false);
    }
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
    const currentVal = this.settings()[section][key];
    if (!valuesDiffer(currentVal, value)) return;

    this.isSaving.set(true);
    try {
      const partial: PartialStudioSettings = {
        [section]: { [key]: value }
      };
      const updated = await this.bridge.setStudioSettings(partial);
      this.settings.set(updated);
      this.feedback.emit(label ? `${label} güncellendi.` : 'Stüdyo ayarı kaydedildi.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Stüdyo ayarı kaydedilemedi.';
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
    if (this.sectionModifiedCounts()[section] === 0) return;
    this.isSaving.set(true);
    try {
      const updated = await this.bridge.resetStudioSettings(section);
      this.settings.set(updated);
      const tabLabel = this.tabs.find((t) => t.id === section)?.label ?? section;
      this.feedback.emit(`${tabLabel} ayarları varsayılana sıfırlandı.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Grup ayarları sıfırlanamadı.';
      this.errorFeedback.emit(msg);
    } finally {
      this.isSaving.set(false);
    }
  }

  async resetAll(): Promise<void> {
    if (this.totalModifiedCount() === 0) return;
    this.isSaving.set(true);
    try {
      const updated = await this.bridge.resetStudioSettings();
      this.settings.set(updated);
      this.feedback.emit('Tüm stüdyo ince ayarları varsayılana sıfırlandı.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Stüdyo ayarları sıfırlanamadı.';
      this.errorFeedback.emit(msg);
    } finally {
      this.isSaving.set(false);
    }
  }

  formatPercent(ratio: number): number {
    return Math.round(ratio * 100);
  }
}
