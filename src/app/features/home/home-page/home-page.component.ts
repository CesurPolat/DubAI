import { Component, HostListener, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { WorkspaceStoreService } from '../../../core/services/workspace-store.service';
import { StudioTopbarComponent } from '../components/studio-topbar/studio-topbar.component';
import { MediaBinComponent } from '../components/media-bin/media-bin.component';
import { PreviewStageComponent } from '../components/preview-stage/preview-stage.component';
import { DubbingInspectorComponent } from '../components/dubbing-inspector/dubbing-inspector.component';
import { StudioTimelineComponent } from '../components/studio-timeline/studio-timeline.component';
import { ImportModalComponent } from '../components/import-modal/import-modal.component';

@Component({
  selector: 'app-home-page',
  standalone: true,
  imports: [
    CommonModule,
    StudioTopbarComponent,
    MediaBinComponent,
    PreviewStageComponent,
    DubbingInspectorComponent,
    StudioTimelineComponent,
    ImportModalComponent
  ],
  templateUrl: './home-page.component.html',
  styleUrl: './home-page.component.css'
})
export class HomePageComponent {
  readonly store = inject(WorkspaceStoreService);

  @HostListener('window:keydown', ['$event'])
  onKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    const isEditingField =
      target?.tagName === 'INPUT' ||
      target?.tagName === 'TEXTAREA' ||
      target?.tagName === 'SELECT' ||
      target?.isContentEditable;

    if (isEditingField) return;

    if (event.code === 'Space') {
      event.preventDefault();
      this.store.togglePlay();
    } else if (event.code === 'ArrowLeft') {
      event.preventDefault();
      this.store.skip(-2);
    } else if (event.code === 'ArrowRight') {
      event.preventDefault();
      this.store.skip(2);
    }
  }
}
