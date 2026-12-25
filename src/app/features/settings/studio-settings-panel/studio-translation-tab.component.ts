import { Component, TemplateRef, ViewChild, inject } from '@angular/core';
import { TranslatePipe } from '@ngx-translate/core';
import { STUDIO_TAB_CONTROLS } from './studio-tab-controls';

@Component({
  selector: 'app-studio-translation-tab',
  standalone: true,
  imports: [TranslatePipe],
  templateUrl: './studio-translation-tab.component.html'
})
export class StudioTranslationTabComponent {
  @ViewChild('basic', { static: true }) readonly basic!: TemplateRef<unknown>;
  @ViewChild('advanced', { static: true }) readonly advanced!: TemplateRef<unknown>;

  protected readonly studio = inject(STUDIO_TAB_CONTROLS);
}
