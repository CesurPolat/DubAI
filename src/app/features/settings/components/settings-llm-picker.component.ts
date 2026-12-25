import { NgClass } from '@angular/common';
import { Component, computed, input, model, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import type { OpenRouterLlmModelInfo } from '../../../core/models/workspace.models';

export function formatContextLength(ctx: number): string {
  if (!ctx || ctx <= 0) return '';
  if (ctx >= 1_000_000) return `${(ctx / 1_000_000).toFixed(ctx % 1_000_000 === 0 ? 0 : 1)}M`;
  if (ctx >= 1_000) return `${Math.round(ctx / 1_000)}K`;
  return String(ctx);
}

@Component({
  selector: 'div[appSettingsLlmPicker]',
  standalone: true,
  imports: [NgClass, FormsModule, TranslatePipe],
  templateUrl: './settings-llm-picker.component.html'
})
export class SettingsLlmPickerComponent {
  readonly llmModelSearch = model('');
  readonly llmModelFilter = model<'all' | 'free' | 'google' | 'openai' | 'anthropic' | 'deepseek'>('all');
  readonly openRouterModelInput = model('');
  readonly filteredLlmModels = input.required<readonly OpenRouterLlmModelInfo[]>();
  readonly activePickerTargetLabel = input.required<string>();
  readonly activePickerSelectedModelId = input.required<string>();
  readonly visibleLlmModels = computed(() => this.filteredLlmModels().slice(0, 40));
  readonly closePicker = output<void>();
  readonly formatContextLength = formatContextLength;
  readonly selectModel = output<string>();
}
