import { NgClass, NgTemplateOutlet } from '@angular/common';
import { Component, TemplateRef, ViewChild, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import {
  DEFAULT_OPENROUTER_DECISION_MODEL, FALLBACK_OPENROUTER_DECISION_MODELS, getOpenRouterDecisionModelProvider
} from '../../../../../shared/studio-presets';
import type { OpenRouterDecisionModelInfo, StudioSettings } from '../../../core/models/workspace.models';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';

const RECOMMENDED_MODEL_IDS = [
  DEFAULT_OPENROUTER_DECISION_MODEL,
  'cloudflare/clef-omni',
  'openai/gpt-6-luna-decisions',
  'perplexity/pplx-decider-v1.3:free'
];

const MODEL_FILTERS = [
  { id: 'all', label: 'common.all' },
  { id: 'audio-image', label: 'settings.decision.audioAndImage' },
  { id: 'image', label: 'settings.decision.image' },
  { id: 'free', label: 'common.free' }
] as const;
type ModelFilter = typeof MODEL_FILTERS[number]['id'];

@Component({
  selector: 'app-settings-decision-section',
  standalone: true,
  imports: [FormsModule, NgClass, NgTemplateOutlet, TranslatePipe],
  templateUrl: './settings-decision-section.component.html'
})
export class SettingsDecisionSectionComponent {
  @ViewChild('content', { static: true }) readonly content!: TemplateRef<unknown>;

  private readonly bridge = inject(ElectronBridgeService);
  readonly dubbing = input<StudioSettings['dubbing']>();
  readonly visible = input(false);
  readonly busy = input(false);
  readonly saveModel = input.required<(id: string) => Promise<boolean>>();

  readonly models = signal<readonly OpenRouterDecisionModelInfo[]>(FALLBACK_OPENROUTER_DECISION_MODELS);
  readonly loading = signal(false);
  readonly pickerOpen = signal(false);
  readonly search = signal('');
  readonly filters = MODEL_FILTERS;
  readonly filter = signal<ModelFilter>('all');
  readonly customId = signal('');
  readonly offlineCatalog = computed(() => {
    const fallback = FALLBACK_OPENROUTER_DECISION_MODELS;
    const models = this.models();
    return models.length === fallback.length && fallback.every((entry, index) =>
      Object.entries(entry).every(([key, value]) => models[index][key as keyof OpenRouterDecisionModelInfo] === value)
    );
  });
  readonly recommendedModels = computed(() => RECOMMENDED_MODEL_IDS.flatMap((id) =>
    this.models().filter((model) => model.id === id)
  ));
  readonly activeModel = computed(() => {
    const id = this.dubbing()?.openRouterDecisionModel || DEFAULT_OPENROUTER_DECISION_MODEL;
    return this.models().find((model) => model.id === id)
      ?? FALLBACK_OPENROUTER_DECISION_MODELS.find((model) => model.id === id)
      ?? { id, name: id, provider: getOpenRouterDecisionModelProvider(id), isFree: id.toLowerCase().endsWith(':free'),
        supportsAudio: undefined, supportsImage: undefined, pricingLabel: undefined };
  });
  readonly filteredModels = computed(() => {
    const filter = this.filter();
    const search = this.search().trim().toLowerCase();
    return this.models().filter((model) =>
      (filter === 'all' || (filter === 'free' && model.isFree) ||
        (model.supportsImage && (filter === 'image' || (filter === 'audio-image' && model.supportsAudio)))) &&
      [model.id, model.name, model.provider].some((value) => value.toLowerCase().includes(search))
    );
  });

  constructor() {
    effect(() => {
      if (this.visible()) untracked(() => void this.loadModels());
    });
  }

  async loadModels(forceRefresh = false): Promise<void> {
    if (this.loading()) return;
    this.loading.set(true);
    try {
      this.models.set(await this.bridge.getOpenRouterDecisionModels(forceRefresh));
    } finally {
      this.loading.set(false);
    }
  }

  togglePicker(): void {
    const open = !this.pickerOpen();
    this.pickerOpen.set(open);
    if (open) {
      this.search.set('');
      this.filter.set('all');
      this.customId.set(this.activeModel().id);
    }
  }

  async selectModel(id = this.customId()): Promise<void> {
    if (this.busy() || !this.dubbing()) return;
    if (await this.saveModel()(id.trim() || DEFAULT_OPENROUTER_DECISION_MODEL)) {
      this.pickerOpen.set(false);
    }
  }
}
