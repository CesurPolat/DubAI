import { Component, HostListener, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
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
    MangaTopbarComponent,
    MangaPagesSidebarComponent,
    MangaCanvasStageComponent,
    MangaInspectorComponent
  ],
  templateUrl: './manga-page.component.html'
})
export class MangaPageComponent {
  readonly store = inject(MangaStoreService);
  readonly isDraggingFile = signal<boolean>(false);

  private dragCounter = 0;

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
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    this.dragCounter = 0;
    this.isDraggingFile.set(false);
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

    if (isEditingField) return;

    if (event.code === 'ArrowLeft') {
      event.preventDefault();
      this.store.stepPage(-1);
    } else if (event.code === 'ArrowRight') {
      event.preventDefault();
      this.store.stepPage(1);
    }
  }
}
