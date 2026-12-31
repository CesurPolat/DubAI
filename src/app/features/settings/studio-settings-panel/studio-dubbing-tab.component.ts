import { NgClass } from '@angular/common';
import { Component, TemplateRef, ViewChild, computed, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ASR_VERIFICATION_MODES, AUDIO_JUDGE_MODES, DEFAULT_OPENROUTER_DECISION_MODEL } from '../../../../../shared/studio-presets';
import { TranslatePipe } from '@ngx-translate/core';
import { STUDIO_TAB_CONTROLS } from './studio-tab-controls';

@Component({
  selector: 'app-studio-dubbing-tab',
  standalone: true,
  imports: [NgClass, TranslatePipe, FormsModule],
  templateUrl: './studio-dubbing-tab.component.html'
})
export class StudioDubbingTabComponent {
  @ViewChild('basic', { static: true }) readonly basic!: TemplateRef<unknown>;
  @ViewChild('advanced', { static: true }) readonly advanced!: TemplateRef<unknown>;

  protected readonly studio = inject(STUDIO_TAB_CONTROLS);

  readonly asrVerificationModes = ASR_VERIFICATION_MODES;
  readonly audioJudgeModes = AUDIO_JUDGE_MODES;
  readonly defaultDecisionModel = DEFAULT_OPENROUTER_DECISION_MODEL;
  readonly sttSummaryModel = computed(() => {
    const { sttEngine, sttModel, openrouterSttModel } = this.studio.settings().dubbing;
    if (sttEngine === 'faster-whisper') return sttModel;
    if (sttEngine === 'openrouter') return openrouterSttModel;
    return 'whisper-1';
  });

  async saveDecisionModel(input: HTMLInputElement): Promise<void> {
    const model = input.value.trim() || this.defaultDecisionModel;
    await this.studio.updateField('dubbing', 'openRouterDecisionModel', model, 'studioSettings.decisionModel');
    input.value = this.studio.settings().dubbing.openRouterDecisionModel;
  }
}
