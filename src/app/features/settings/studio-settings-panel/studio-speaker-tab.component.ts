import { NgClass } from '@angular/common';
import { Component, TemplateRef, ViewChild, inject } from '@angular/core';
import { TranslatePipe } from '@ngx-translate/core';
import { STUDIO_TAB_CONTROLS } from './studio-tab-controls';

@Component({
  selector: 'app-studio-speaker-tab',
  standalone: true,
  imports: [NgClass, TranslatePipe],
  templateUrl: './studio-speaker-tab.component.html'
})
export class StudioSpeakerTabComponent {
  @ViewChild('basic', { static: true }) readonly basic!: TemplateRef<unknown>;
  @ViewChild('advanced', { static: true }) readonly advanced!: TemplateRef<unknown>;

  protected readonly studio = inject(STUDIO_TAB_CONTROLS);

  readonly overlapSeparationOptions = [
    { id: 'off', label: 'common.off' },
    { id: 'mossformer2', label: 'studioSettings.options.mossformer2' }
  ] as const;

  readonly emotionAnalysisOptions = [
    { id: 'off', label: 'common.off' },
    { id: 'smart', label: 'studioSettings.emotionModes.smart' },
    { id: 'all', label: 'studioSettings.emotionModes.all' }
  ] as const;

  readonly emotionEngineOptions = [
    { id: 'openrouter-audio', label: 'studioSettings.emotionEngines.openrouterAudio' },
    { id: 'local-ser', label: 'studioSettings.emotionEngines.localSer' }
  ] as const;

  formatPercent(ratio: number): number {
    return Math.round(ratio * 100);
  }

  onEmotionModelChange(event: Event): void {
    const input = event.target as HTMLInputElement;
    const value = input.value.trim() || 'google/gemini-2.5-flash';
    input.value = value;
    void this.studio.updateField('diarization', 'openrouterEmotionModel', value, 'studioSettings.openrouterEmotionModel');
  }
}
