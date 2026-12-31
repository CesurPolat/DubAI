import { InjectionToken } from '@angular/core';
import type { StudioSettingsPanelComponent } from './studio-settings-panel.component';

export const STUDIO_TAB_CONTROLS = new InjectionToken<Pick<StudioSettingsPanelComponent,
  'settings' | 'isSaving' | 'isFieldModified' | 'updateField' | 'onNumericChange' | 'onEnterBlur' |
  'uvrModel' | 'uvrModels' | 'uvrModelChange' | 'openAiModels' | 'openEmotionSettings' | 'openDecisionSettings'
>>('Studio tab controls');
