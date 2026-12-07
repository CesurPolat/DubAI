import { Component, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matChevronLeft,
  matChevronRight,
  matDelete,
  matHub,
  matMovie,
  matMyLocation,
  matRecordVoiceOver,
  matSubtitles
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import {
  AI_VOICES,
  SegmentStatus,
  formatShortTime,
  isKeepOriginalText
} from '../../../../core/models/workspace.models';
import { VoiceVectorMapComponent } from '../voice-vector-map/voice-vector-map.component';

@Component({
  selector: 'app-dubbing-inspector',
  standalone: true,
  imports: [CommonModule, FormsModule, NgIcon, VoiceVectorMapComponent],
  providers: [
    provideIcons({
      matAdd,
      matChevronLeft,
      matChevronRight,
      matDelete,
      matHub,
      matMovie,
      matMyLocation,
      matRecordVoiceOver,
      matSubtitles
    })
  ],
  templateUrl: './dubbing-inspector.component.html'
})
export class DubbingInspectorComponent {
  readonly store = inject(WorkspaceStoreService);
  readonly voices = AI_VOICES;
  readonly formatShortTime = formatShortTime;
  readonly isKeepOriginalText = isKeepOriginalText;

  readonly followPlayhead = signal<boolean>(true);
  readonly activePlayheadId = computed(() => this.store.activeSegmentAtPlayhead()?.id ?? null);
  readonly segmentsScroll = viewChild<ElementRef<HTMLDivElement>>('segmentsScroll');

  private lastScrolledId: string | null = null;

  constructor() {
    effect(() => {
      const follow = this.followPlayhead();
      const activeId = this.activePlayheadId();
      const tab = this.store.inspectorTab();
      const collapsed = this.store.rightPanelCollapsed();
      const scrollEl = this.segmentsScroll()?.nativeElement;

      if (!follow || !activeId || tab !== 'segments' || collapsed || !scrollEl) {
        return;
      }

      if (activeId === this.lastScrolledId) {
        return;
      }

      // Do not hijack scroll if user is actively typing inside the inspector
      const focused = document.activeElement as HTMLElement | null;
      if (
        focused &&
        scrollEl.contains(focused) &&
        (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA' || focused.tagName === 'SELECT')
      ) {
        return;
      }

      this.lastScrolledId = activeId;
      this.scrollSegmentIntoView(scrollEl, activeId);
    });

    // When returning to Segments tab with a selected segment (e.g. clicked from Voice Vector Map), scroll directly to it
    effect(() => {
      const tab = this.store.inspectorTab();
      const selectedId = this.store.selectedSegmentId();
      const collapsed = this.store.rightPanelCollapsed();
      const scrollEl = this.segmentsScroll()?.nativeElement;

      if (tab !== 'segments' || !selectedId || collapsed || !scrollEl) {
        return;
      }

      this.scrollSegmentIntoView(scrollEl, selectedId);
    });
  }

  toggleFollowPlayhead(): void {
    const next = !this.followPlayhead();
    this.followPlayhead.set(next);
    if (next) {
      this.lastScrolledId = null;
      const activeId = this.activePlayheadId();
      const scrollEl = this.segmentsScroll()?.nativeElement;
      if (activeId && scrollEl) {
        this.lastScrolledId = activeId;
        this.scrollSegmentIntoView(scrollEl, activeId);
      }
    }
  }

  private scrollSegmentIntoView(scrollEl: HTMLDivElement, segmentId: string): void {
    requestAnimationFrame(() => {
      const card = scrollEl.querySelector<HTMLElement>(`[data-segment-id="${CSS.escape(segmentId)}"]`);
      if (!card) return;
      const containerRect = scrollEl.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const offsetTop = cardRect.top - containerRect.top + scrollEl.scrollTop;
      const targetTop = Math.max(0, offsetTop - containerRect.height / 2 + cardRect.height / 2);
      scrollEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    });
  }

  statusLabel(status: SegmentStatus): string {
    switch (status) {
      case 'dubbed':
        return 'Dublaj Hazır';
      case 'translated':
        return 'Çevrildi';
      default:
        return 'Taslak';
    }
  }

  isPartialDubbing(segmentId: string): boolean {
    return this.store.partialDubbingSegmentIds().has(segmentId);
  }

  speakerTranslatedCount(speaker: string): number {
    const key = (speaker || '').trim().toLowerCase();
    if (!key) return 0;
    return this.store
      .activeProject()
      .segments.filter(
        (s) =>
          (s.speaker || '').trim().toLowerCase() === key &&
          s.translatedText.trim().length > 0 &&
          !isKeepOriginalText(s.translatedText)
      ).length;
  }

  formatFileSize(bytes?: number): string {
    if (!bytes) return '—';
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(1)} MB`;
  }
}
