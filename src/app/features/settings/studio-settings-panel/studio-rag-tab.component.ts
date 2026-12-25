import { NgClass } from '@angular/common';
import { Component, TemplateRef, ViewChild, inject } from '@angular/core';
import { TranslatePipe } from '@ngx-translate/core';
import { STUDIO_TAB_CONTROLS } from './studio-tab-controls';

@Component({
  selector: 'app-studio-rag-tab',
  standalone: true,
  imports: [NgClass, TranslatePipe],
  templateUrl: './studio-rag-tab.component.html'
})
export class StudioRagTabComponent {
  @ViewChild('basic', { static: true }) readonly basic!: TemplateRef<unknown>;
  @ViewChild('advanced', { static: true }) readonly advanced!: TemplateRef<unknown>;

  protected readonly studio = inject(STUDIO_TAB_CONTROLS);
}
