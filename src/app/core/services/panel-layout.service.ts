import { DOCUMENT } from '@angular/common';
import { Injectable, computed, inject, signal } from '@angular/core';
import {
  MANGA_SIBLING,
  PANEL_LIMITS,
  PanelId,
  PanelLayoutState,
  PanelViewport,
  clampPanelSize,
  fitPanelLayout,
  getPanelBounds,
  parseStoredPanelLayout,
  serializePanelLayout,
} from './panel-layout.utils';

const STORAGE_KEY = 'dubai.panelLayout.v1';

@Injectable({ providedIn: 'root' })
export class PanelLayoutService {
  private readonly window = inject(DOCUMENT).defaultView;
  private readonly preferred = signal(this.load());
  private readonly viewport = signal<PanelViewport | undefined>(
    this.window ? { width: this.window.innerWidth, height: this.window.innerHeight } : undefined,
  );

  // Window constraints are temporary. Keep the preferred layout for wider or taller windows.
  readonly sizes = computed(() => {
    const viewport = this.viewport();
    return viewport ? fitPanelLayout(this.preferred(), viewport) : this.preferred();
  });

  readonly bounds = computed(() => {
    const viewport = this.viewport();
    const sizes = this.sizes();
    return {
      dubbingInspectorWidth: getPanelBounds('dubbingInspectorWidth', viewport),
      dubbingTimelineHeight: getPanelBounds('dubbingTimelineHeight', viewport),
      mangaSidebarWidth: getPanelBounds('mangaSidebarWidth', viewport, sizes.mangaInspectorWidth),
      mangaInspectorWidth: getPanelBounds('mangaInspectorWidth', viewport, sizes.mangaSidebarWidth),
    };
  });

  setSize(panel: PanelId, px: number): void {
    this.updateSize(panel, px);
  }

  adjustSize(panel: PanelId, deltaPx: number): void {
    this.setSize(panel, this.sizes()[panel] + deltaPx);
  }

  resetPanel(panel: PanelId): void {
    this.updateSize(panel, PANEL_LIMITS[panel].default, true);
  }

  clampToViewport(width: number, height: number): void {
    const previous = this.viewport();
    if (width !== previous?.width || height !== previous.height) {
      this.viewport.set({ width, height });
    }
  }

  private updateSize(panel: PanelId, px: number, reset = false): void {
    const sizes = this.sizes();
    const isMangaPanel = panel === 'mangaSidebarWidth' || panel === 'mangaInspectorWidth';
    const sibling = isMangaPanel ? MANGA_SIBLING[panel] : undefined;
    const size = clampPanelSize(panel, px, this.viewport(), sibling && sizes[sibling]);
    const preferred = this.preferred();
    if (sizes[panel] === size && (!reset || preferred[panel] === size)) return;

    const next = { ...preferred, [panel]: size };
    if (sibling && sizes[panel] !== size) next[sibling] = sizes[sibling];
    this.preferred.set(next);
    try {
      this.window?.localStorage.setItem(STORAGE_KEY, serializePanelLayout(next));
    } catch {
      // Resizing remains available when storage is disabled.
    }
  }

  private load(): PanelLayoutState {
    try {
      return parseStoredPanelLayout(this.window?.localStorage.getItem(STORAGE_KEY) ?? null);
    } catch {
      return parseStoredPanelLayout(null);
    }
  }
}