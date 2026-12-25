import { NgClass } from '@angular/common';
import { Component, TemplateRef, ViewChild, computed, inject, effect, input, output, signal, untracked, type Signal, type WritableSignal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import { I18nService } from '../../../core/services/i18n.service';
import { FALLBACK_OPENROUTER_STT_MODELS, STT_ENGINES, STT_MODELS } from '../../../../../shared/studio-presets';
import type { OpenRouterSttModelInfo, StudioSettings } from '../../../core/models/workspace.models';

type SttField = 'sttEngine' | 'sttModel' | 'openrouterSttModel';

const STT_ENGINE_BADGES = {
  'faster-whisper': 'settings.stt.localBadge',
  openrouter: 'settings.stt.openRouterBadge',
  'openai-whisper': 'settings.stt.openAiBadge'
};
const STT_PROVIDER_FILTERS = ['openai', 'elevenlabs', 'mistralai'] as const;
type SttModelFilter = 'all' | 'free' | typeof STT_PROVIDER_FILTERS[number];

@Component({
  selector: 'app-settings-stt-section',
  standalone: true,
  imports: [NgClass, TranslatePipe, FormsModule],
  templateUrl: './settings-stt-section.component.html'
})
export class SettingsSttSectionComponent {
  @ViewChild('content', { static: true }) readonly content!: TemplateRef<unknown>;

  private readonly bridge = inject(ElectronBridgeService);
  private readonly i18n = inject(I18nService);

  readonly feedback = output<string>();
  readonly errorFeedback = output<string>();

  readonly sharedStudioSettings = input.required<WritableSignal<StudioSettings | null>>();
  readonly studioSettings = computed(() => this.sharedStudioSettings()());
  readonly isLoading = input(false);
  readonly visible = input(false);
  readonly isStudioBusy = input.required<Signal<boolean>>();

  readonly isSavingStt = signal(false);
  readonly sttEngines = STT_ENGINES;
  readonly sttModels = STT_MODELS;
  readonly sttEngineBadges = STT_ENGINE_BADGES;
  readonly sttSettingsBusy = computed(() => this.isSavingStt() || this.isStudioBusy()());
  readonly openRouterSttModels = signal<readonly OpenRouterSttModelInfo[]>(FALLBACK_OPENROUTER_STT_MODELS);
  readonly isLoadingSttModels = signal(false);
  readonly sttPickerOpen = signal(false);
  readonly sttModelSearch = signal('');
  readonly sttModelFilter = signal<SttModelFilter>('all');
  readonly openRouterSttModelInput = signal('');
  readonly usesFallbackSttCatalog = computed(() => {
    const models = this.openRouterSttModels();
    return models.length === FALLBACK_OPENROUTER_STT_MODELS.length
      && models.every((model, index) => model.id === FALLBACK_OPENROUTER_STT_MODELS[index].id
        && model.name === FALLBACK_OPENROUTER_STT_MODELS[index].name && !model.isFree && !model.pricingLabel);
  });
  readonly recommendedSttModels = computed(() => {
    const models = this.openRouterSttModels();
    return FALLBACK_OPENROUTER_STT_MODELS
      .filter((candidate) => candidate.id !== 'openai/whisper-1')
      .flatMap((candidate) => {
        const match = models.find((model) => model.id === candidate.id)
          ?? models.find((model) => model.id.startsWith(candidate.id + '-'));
        return match ? [match] : [];
      });
  });
  readonly sttProviderFilters = computed(() => STT_PROVIDER_FILTERS.filter(
    (provider) => this.openRouterSttModels().some((model) => model.provider === provider)
  ));
  readonly freeSttModelCount = computed(() => this.openRouterSttModels().filter((model) => model.isFree).length);
  readonly displaySttModels = computed(() => {
    const filter = this.sttModelFilter();
    const search = this.sttModelSearch().trim().toLowerCase();
    return this.openRouterSttModels().filter((model) =>
      (filter === 'all' || (filter === 'free' ? model.isFree : model.provider === filter))
      && [model.id, model.name, model.provider].some((value) => value.toLowerCase().includes(search))
    );
  });
  readonly activeOpenRouterSttModel = computed(() => {
    const id = this.studioSettings()?.dubbing.openrouterSttModel;
    if (!id) return null;
    return this.openRouterSttModels().find((model) => model.id === id)
      ?? FALLBACK_OPENROUTER_STT_MODELS.find((model) => model.id === id)
      ?? { id, name: id, provider: id.includes('/') ? id.split('/')[0] : '', isFree: id.toLowerCase().endsWith(':free') };
  });
  private readonly showOpenRouterSttModels = computed(
    () => this.visible() && this.studioSettings()?.dubbing.sttEngine === 'openrouter'
  );

  constructor() {
    effect(() => {
      if (this.showOpenRouterSttModels()) untracked(() => void this.loadOpenRouterSttModels());
    });
  }

  private async loadOpenRouterSttModels(forceRefresh = false): Promise<void> {
    if (this.isLoadingSttModels()) return;
    this.isLoadingSttModels.set(true);
    try {
      this.openRouterSttModels.set(await this.bridge.getOpenRouterSttModels(forceRefresh));
      const filter = this.sttModelFilter();
      if (filter === 'free' ? !this.freeSttModelCount() : filter !== 'all' && !this.sttProviderFilters().includes(filter)) {
        this.sttModelFilter.set('all');
      }
    } finally {
      this.isLoadingSttModels.set(false);
    }
  }

  refreshOpenRouterSttModels(): Promise<void> {
    return this.loadOpenRouterSttModels(true);
  }

  toggleSttPicker(): void {
    const open = !this.sttPickerOpen();
    this.sttPickerOpen.set(open);
    if (open) {
      this.sttModelSearch.set('');
      this.sttModelFilter.set('all');
      this.openRouterSttModelInput.set(this.activeOpenRouterSttModel()?.id ?? '');
    }
  }

  async saveOpenRouterSttModel(id = this.openRouterSttModelInput()): Promise<void> {
    const value = id.trim();
    if (value && await this.saveSttSetting('openrouterSttModel', value)) {
      this.sttPickerOpen.set(false);
    }
  }

  async saveSttSetting<Field extends SttField>(field: Field, value: StudioSettings['dubbing'][Field]): Promise<boolean> {
    const settings = this.studioSettings();
    if (!settings || this.sttSettingsBusy()) return false;
    if (settings.dubbing[field] === value) return true;

    this.isSavingStt.set(true);
    try {
      const updated = await this.bridge.setStudioSettings({ dubbing: { [field]: value } });
      this.sharedStudioSettings().set(updated);
      if (field === 'sttEngine') this.sttPickerOpen.set(false);
      this.feedback.emit(this.i18n.instant('studioSettings.feedback.studioSettingSaved'));
      return true;
    } catch (error) {
      console.error(error);
      this.errorFeedback.emit(this.i18n.instant('studioSettings.feedback.couldNotSaveTheStudioSetting'));
      return false;
    } finally {
      this.isSavingStt.set(false);
    }
  }
}
