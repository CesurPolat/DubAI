import { Component, ElementRef, ViewChild, computed, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matLock,
  matLockOpen,
  matVolumeOff,
  matVolumeUp,
  matZoomIn,
  matZoomOut
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { formatShortTime } from '../../../../core/models/workspace.models';

@Component({
  selector: 'app-studio-timeline',
  standalone: true,
  imports: [CommonModule, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matLock,
      matLockOpen,
      matVolumeOff,
      matVolumeUp,
      matZoomIn,
      matZoomOut
    })
  ],
  templateUrl: './studio-timeline.component.html'
})
export class StudioTimelineComponent {
  readonly store = inject(WorkspaceStoreService);
  readonly formatShortTime = formatShortTime;
  readonly zoomPercent = computed(() => Math.round(this.store.timelineZoom() * 100));

  @ViewChild('tracksCanvas') tracksCanvas?: ElementRef<HTMLDivElement>;

  private isScrubbing = false;

  // Deterministic decorative waveform bars for A1 Original Audio track
  readonly waveformBars = Array.from({ length: 96 }, (_, i) => {
    const val = Math.abs(Math.sin(i * 0.45) * 0.65 + Math.cos(i * 1.15) * 0.35);
    return Math.max(16, Math.round(val * 92));
  });

  readonly rulerTicks = computed(() => {
    const total = this.store.duration();
    const step = total > 180 ? 30 : total > 60 ? 10 : 5;
    const ticks: { sec: number; leftPct: number; label: string }[] = [];
    for (let s = 0; s <= total; s += step) {
      ticks.push({
        sec: s,
        leftPct: (s / total) * 100,
        label: formatShortTime(s)
      });
    }
    return ticks;
  });

  readonly playheadPercent = computed(() => {
    const total = this.store.duration();
    if (total <= 0) return 0;
    return Math.min(100, Math.max(0, (this.store.currentTime() / total) * 100));
  });

  leftPercent(sec: number): number {
    const total = this.store.duration();
    return total > 0 ? Math.max(0, (sec / total) * 100) : 0;
  }

  widthPercent(start: number, end: number): number {
    const total = this.store.duration();
    if (total <= 0) return 0;
    return Math.max(1.2, ((end - start) / total) * 100);
  }

  onPointerDown(event: MouseEvent): void {
    this.isScrubbing = true;
    this.seekFromEvent(event);
  }

  onPointerMove(event: MouseEvent): void {
    if (!this.isScrubbing) return;
    this.seekFromEvent(event);
  }

  onPointerUp(): void {
    this.isScrubbing = false;
  }

  private seekFromEvent(event: MouseEvent): void {
    const el = this.tracksCanvas?.nativeElement;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    this.store.seek(ratio * this.store.duration());
  }
}
