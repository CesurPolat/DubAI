import { Component, HostListener, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { TranslatePipe } from '@ngx-translate/core';
import { PanelLayoutService } from '../../../core/services/panel-layout.service';
import { PanelResizerComponent } from '../../../shared/components/panel-resizer/panel-resizer.component';
import { MangaStoreService } from '../../../core/services/manga-store.service';
import { MangaTopbarComponent } from '../components/manga-topbar/manga-topbar.component';
import { MangaPagesSidebarComponent } from '../components/manga-pages-sidebar/manga-pages-sidebar.component';
import { MangaCanvasStageComponent } from '../components/manga-canvas-stage/manga-canvas-stage.component';
import { MangaInspectorComponent } from '../components/manga-inspector/manga-inspector.component';

@Component({
  selector: 'app-manga-page',
  standalone: true,
  imports: [
    CommonModule,
    TranslatePipe,
    MangaTopbarComponent,
    MangaPagesSidebarComponent,
    MangaCanvasStageComponent,
    MangaInspectorComponent,
    PanelResizerComponent
  ],
  templateUrl: './manga-page.component.html'
})
export class MangaPageComponent {
  readonly store = inject(MangaStoreService);
  readonly isDraggingFile = signal<boolean>(false);

  readonly panelLayout = inject(PanelLayoutService);
  private dragCounter = 0;

  constructor() {
    this.onWindowResize();
  }

  @HostListener('window:resize')
  onWindowResize(): void {
    this.panelLayout.clampToViewport(window.innerWidth, window.innerHeight);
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
  onWindowDrop(event: DragEvent): void {
    this.dragCounter = 0;
    this.isDraggingFile.set(false);
    this.store.isRefDropActive.set(false);
    if (event.defaultPrevented) return;
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    this.store.importDroppedFiles(Array.from(event.dataTransfer.files));
  }

  @HostListener('window:keydown', ['$event'])
  onKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    const isEditingField =
      target?.tagName === 'INPUT' ||
      target?.tagName === 'TEXTAREA' ||
      target?.tagName === 'SELECT' ||
      target?.isContentEditable;

    if (isEditingField) {
      if (event.key === 'Escape') {
        target?.blur();
      }
      return;
    }

    const activePage = this.store.activePage();

    // P: Toggle Pin Mode
    if (event.code === 'KeyP' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (activePage) {
        event.preventDefault();
        this.store.pinMode.update((v) => !v);
      }
      return;
    }

    // Escape: Exit Pin Mode & deselect pin
    if (event.key === 'Escape') {
      if (this.store.pinMode() || this.store.selectedPinId()) {
        event.preventDefault();
        this.store.pinMode.set(false);
        this.store.selectedPinId.set(null);
      }
      return;
    }

    // Delete / Backspace: Remove currently selected pin
    if (event.key === 'Delete' || event.key === 'Backspace') {
      const selPinId = this.store.selectedPinId();
      if (activePage && selPinId) {
        event.preventDefault();
        this.store.removeRevisionPin(activePage.id, selPinId);
      }
      return;
    }

    // Ctrl+Z / Cmd+Z: Undo (remove last dropped pin on active page)
    if ((event.ctrlKey || event.metaKey) && event.code === 'KeyZ' && !event.shiftKey) {
      if (activePage && (activePage.revisionPins?.length || 0) > 0) {
        event.preventDefault();
        this.store.removeLastRevisionPin(activePage.id);
      }
      return;
    }

    if (event.code === 'ArrowLeft') {
      event.preventDefault();
      this.store.stepPage(-1);
    } else if (event.code === 'ArrowRight') {
      event.preventDefault();
      this.store.stepPage(1);
    }
  }
}
