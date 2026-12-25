import { NgClass } from '@angular/common';
import { Component, input, model, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import type { OpenRouterTtsModelInfo } from '../../../core/models/workspace.models';

@Component({
  selector: 'div[appSettingsTtsPicker]',
  standalone: true,
  imports: [NgClass, FormsModule, TranslatePipe],
  templateUrl: './settings-tts-picker.component.html'
})
export class SettingsTtsPickerComponent {
  readonly ttsModelSearch = model('');
  readonly ttsModelFilter = model<'all' | 'clone' | 'free'>('all');
  readonly openRouterTtsModelInput = model('');
  readonly displayTtsModels = input.required<readonly OpenRouterTtsModelInfo[]>();
  readonly cloneModelCount = input.required<number>();
  readonly freeModelCount = input.required<number>();
  readonly activeModelId = input<string>();
  readonly selectModel = output<string>();
}
