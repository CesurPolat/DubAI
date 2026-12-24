import { TranslatePipe } from '@ngx-translate/core';
import { Component, DestroyRef, ElementRef, HostListener, afterNextRender, inject, signal, viewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { PanelLayoutService } from '../../../core/services/panel-layout.service';
import { PanelResizerComponent } from '../../../shared/components/panel-resizer/panel-resizer.component';
import { WorkspaceStoreService } from '../../../core/services/workspace-store.service';
import { StudioTopbarComponent } from '../components/studio-topbar/studio-topbar.component';
import { PreviewStageComponent } from '../components/preview-stage/preview-stage.component';
import { DubbingInspectorComponent } from '../components/dubbing-inspector/dubbing-inspector.component';
import { StudioTimelineComponent } from '../components/studio-timeline/studio-timeline.component';
import { ImportModalComponent } from '../components/import-modal/import-modal.component';

@Component({
  selector: 'app-home-page',
  standalone: true,
  imports: [
    TranslatePipe,
    CommonModule,
    StudioTopbarComponent,
    PreviewStageComponent,
    DubbingInspectorComponent,
    StudioTimelineComponent,
    ImportModalComponent,
    PanelResizerComponent
  ],
  templateUrl: './home-page.component.html',
  styleUrl: './home-page.component.css'
})
export class HomePageComponent {
  readonly store = inject(WorkspaceStoreService);
  readonly isDraggingFile = signal<boolean>(false);

  readonly panelLayout = inject(PanelLayoutService);
  private readonly workspace = viewChild.required<ElementRef<HTMLElement>>('workspace');
  private dragCounter = 0;

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      const workspace = this.workspace().nativeElement;
      const clampLayout = () => {
        this.panelLayout.clampToViewport(workspace.clientWidth, workspace.clientHeight);
      };

      clampLayout();
      const observer = new ResizeObserver(clampLayout);
      observer.observe(workspace);
      destroyRef.onDestroy(() => observer.disconnect());
    });
  }

  @HostListener('window:dragenter', ['$event'])
  onWindowDragEnter(event: DragEvent): void {
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault();
      this.dragCounter++;
      this.isDraggingFile.set(true);
    }
  }

  @HostListener('window:dragover', ['$event'])
  onWindowDragOver(event: DragEvent): void {
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault();
    }
  }

  @HostListener('window:dragleave', ['$event'])
  onWindowDragLeave(event: DragEvent): void {
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault();
      this.dragCounter = Math.max(0, this.dragCounter - 1);
      if (this.dragCounter === 0) {
        this.isDraggingFile.set(false);
      }
    }
  }

  @HostListener('window:drop', ['$event'])
  async onWindowDrop(event: DragEvent): Promise<void> {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    this.dragCounter = 0;
    this.isDraggingFile.set(false);

    // If Import Modal is open, let the modal handle its own drop
    if (this.store.importModalOpen()) return;

    const files = Array.from(event.dataTransfer.files);
    for (const file of files) {
      try {
        await this.store.importDroppedFile(file);
      } catch {
        // Error is already surfaced in store.errorMessage
      }
    }
  }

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
