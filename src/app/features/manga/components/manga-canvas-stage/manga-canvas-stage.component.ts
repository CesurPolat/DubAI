import { Component, ElementRef, HostListener, ViewChild, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAddPhotoAlternate,
  matAutoFixHigh,
  matChevronLeft,
  matChevronRight,
  matColorLens,
  matCompare,
  matDownload,
  matFitScreen,
  matFolderOpen,
  matPictureAsPdf,
  matPushPin,
  matZoomIn,
  matZoomOut
} from '@ng-icons/material-icons/baseline';
import { MangaStoreService } from '../../../../core/services/manga-store.service';
import { I18nService } from '../../../../core/services/i18n.service';
import { MangaViewMode } from '../../../../core/models/manga.models';

@Component({
  selector: 'app-manga-canvas-stage',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, NgIcon],
  providers: [
    provideIcons({
      matAddPhotoAlternate,
      matAutoFixHigh,
      matChevronLeft,
      matChevronRight,
      matColorLens,
      matCompare,
      matDownload,
      matFitScreen,
      matFolderOpen,
      matPictureAsPdf,
      matPushPin,
      matZoomIn,
      matZoomOut
    })
  ],
  templateUrl: './manga-canvas-stage.component.html'
})
export class MangaCanvasStageComponent {
  readonly store = inject(MangaStoreService);
  private readonly i18n = inject(I18nService);

  @ViewChild('splitContainer') splitContainer?: ElementRef<HTMLDivElement>;

  readonly isDraggingSplit = signal<boolean>(false);
  readonly panX = signal<number>(0);
  readonly panY = signal<number>(0);
  readonly isPanning = signal<boolean>(false);
  readonly isAltHeld = signal<boolean>(false);
  readonly originalSize = signal<{ w: number; h: number } | null>(null);
  readonly originalDims = computed<string>(() => {
    const s = this.originalSize();
    return s ? `${s.w}×${s.h}` : '';
  });
  readonly sentInputDims = computed<string>(() => {
    const s = this.originalSize();
    const maxEdge = this.store.activeChapter().settings.inputMaxEdge ?? 1280;
    if (!s || maxEdge <= 0) return '';
    const longest = Math.max(s.w, s.h);
    if (longest <= maxEdge) return '';
    const scale = maxEdge / longest;
    return `${Math.max(1, Math.round(s.w * scale))}×${Math.max(1, Math.round(s.h * scale))}`;
  });
  readonly colorizedDims = signal<string>('');

  readonly comparableVersions = computed(() => {
    const page = this.store.activePage();
    if (!page?.versions?.length) return [];
    return page.versions.filter((v) => v.id !== page.activeVersionId);
  });

  readonly compareLeftUrl = computed<string>(() => {
    const page = this.store.activePage();
    if (!page) return '';
    const leftId = this.store.compareLeftSource();
    if (leftId !== 'original') {
      const ver = page.versions?.find((v) => v.id === leftId);
      if (ver?.outputUrl) return ver.outputUrl;
    }
    return page.originalUrl;
  });

  readonly compareLeftLabel = computed<string>(() => {
    this.i18n.lang();
    const page = this.store.activePage();
    const leftId = this.store.compareLeftSource();
    if (leftId !== 'original') {
      const ver = page?.versions?.find((v) => v.id === leftId);
      if (ver) return `v${ver.versionNumber}`;
    }
    return this.i18n.instant('manga.common.original');
  });

  readonly activeVersionLabel = computed<string>(() => {
    this.i18n.lang();
    const ver = this.store.activePageVersion();
    return ver ? `v${ver.versionNumber}` : this.i18n.instant('manga.common.colorized');
  });

  describePinRegion(xPct: number, yPct: number): string {
    const v =
      yPct < 33
        ? this.i18n.instant('manga.inspector.pins.regionTop')
        : yPct > 66
          ? this.i18n.instant('manga.inspector.pins.regionBottom')
          : this.i18n.instant('manga.inspector.pins.regionMiddle');
    const h =
      xPct < 33
        ? this.i18n.instant('manga.inspector.pins.regionLeft')
        : xPct > 66
          ? this.i18n.instant('manga.inspector.pins.regionRight')
          : this.i18n.instant('manga.inspector.pins.regionCenter');
    if (xPct >= 33 && xPct <= 66 && yPct >= 33 && yPct <= 66) {
      return this.i18n.instant('manga.inspector.pins.regionExactCenter');
    }
    return this.i18n.instant('manga.inspector.pins.regionFormat', { h, v });
  }

  pinTooltip(pin: { xPct: number; yPct: number; note?: string }, index: number): string {
    return this.i18n.instant('manga.stage.pinTooltip', {
      index: index + 1,
      region: this.describePinRegion(pin.xPct, pin.yPct),
      note: pin.note || this.i18n.instant('manga.inspector.pins.noNote')
    });
  }

  readonly activeVersionIndex = computed<number>(() => {
    const page = this.store.activePage();
    if (!page?.versions?.length) return -1;
    const idx = page.versions.findIndex((v) => v.id === page.activeVersionId);
    return idx === -1 ? page.versions.length - 1 : idx;
  });

  onOriginalImageLoad(event: Event): void {
    const img = event.target as HTMLImageElement | null;
    if (img?.naturalWidth && img?.naturalHeight) {
      this.originalSize.set({ w: img.naturalWidth, h: img.naturalHeight });
    }
  }

  onColorizedImageLoad(event: Event): void {
    const img = event.target as HTMLImageElement | null;
    if (img?.naturalWidth && img?.naturalHeight) {
      this.colorizedDims.set(`${img.naturalWidth}×${img.naturalHeight}`);
    }
  }

  togglePinMode(): void {
    this.store.pinMode.update((v) => !v);
  }

  onImageOverlayClick(event: MouseEvent, container: HTMLElement): void {
    // Allow pinning either when Pin Mode is active OR anytime with Alt+Click
    if (!this.store.pinMode() && !event.altKey) return;
    const page = this.store.activePage();
    if (!page) return;
    event.stopPropagation();
    event.preventDefault();
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPct = ((event.clientX - rect.left) / rect.width) * 100;
    const yPct = ((event.clientY - rect.top) / rect.height) * 100;
    this.store.addRevisionPin(page.id, xPct, yPct);
  }

  onPinClick(event: MouseEvent, pinId: string): void {
    event.stopPropagation();
    this.store.focusRevisionPin(pinId);
  }

  onPinRightClick(event: MouseEvent, pageId: string, pinId: string): void {
    event.preventDefault();
    event.stopPropagation();
    this.store.removeRevisionPin(pageId, pinId);
  }

  onPinRemoveClick(event: MouseEvent, pageId: string, pinId: string): void {
    event.stopPropagation();
    this.store.removeRevisionPin(pageId, pinId);
  }

  @HostListener('window:keydown', ['$event'])
  onWindowKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Alt') {
      this.isAltHeld.set(true);
    }
  }

  @HostListener('window:keyup', ['$event'])
  onWindowKeyUp(event: KeyboardEvent): void {
    if (event.key === 'Alt') {
      this.isAltHeld.set(false);
    }
  }

  @HostListener('window:blur')
  onWindowBlur(): void {
    this.isAltHeld.set(false);
  }

  private panStartX = 0;
  private panStartY = 0;
  private panOriginX = 0;
  private panOriginY = 0;

  setViewMode(mode: MangaViewMode): void {
    this.store.viewMode.set(mode);
  }

  zoomIn(): void {
    this.store.zoom.update((z) => Math.min(300, z + 20));
  }

  zoomOut(): void {
    this.store.zoom.update((z) => Math.max(40, z - 20));
  }

  resetZoom(): void {
    this.store.zoom.set(100);
    this.panX.set(0);
    this.panY.set(0);
  }

  onWheel(event: WheelEvent): void {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const delta = event.deltaY < 0 ? 15 : -15;
    this.store.zoom.update((z) => Math.max(40, Math.min(300, z + delta)));
  }

  onSplitPointerDown(event: PointerEvent): void {
    event.stopPropagation();
    event.preventDefault();
    this.isDraggingSplit.set(true);
    this.updateSplitFromClientX(event.clientX);
  }

  onStagePointerDown(event: PointerEvent): void {
    if (this.store.zoom() <= 100) return;
    if (event.button !== 0) return;
    this.isPanning.set(true);
    this.panStartX = event.clientX;
    this.panStartY = event.clientY;
    this.panOriginX = this.panX();
    this.panOriginY = this.panY();
  }

  @HostListener('window:pointermove', ['$event'])
  onWindowPointerMove(event: PointerEvent): void {
    if (this.isDraggingSplit()) {
      this.updateSplitFromClientX(event.clientX);
      return;
    }
    if (this.isPanning()) {
      this.panX.set(this.panOriginX + (event.clientX - this.panStartX));
      this.panY.set(this.panOriginY + (event.clientY - this.panStartY));
    }
  }

  @HostListener('window:pointerup')
  onWindowPointerUp(): void {
    if (this.isDraggingSplit()) {
      this.isDraggingSplit.set(false);
    }
    if (this.isPanning()) {
      this.isPanning.set(false);
    }
  }

  private updateSplitFromClientX(clientX: number): void {
    const el = this.splitContainer?.nativeElement;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    this.store.splitPosition.set(Math.max(2, Math.min(98, Math.round(pct * 10) / 10)));
  }
}
