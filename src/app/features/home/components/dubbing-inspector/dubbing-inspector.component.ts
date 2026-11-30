import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matChevronLeft,
  matChevronRight,
  matDelete,
  matMovie,
  matRecordVoiceOver,
  matSubtitles
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import {
  AI_VOICES,
  SegmentStatus,
  formatShortTime
} from '../../../../core/models/workspace.models';

@Component({
  selector: 'app-dubbing-inspector',
  standalone: true,
  imports: [CommonModule, FormsModule, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matChevronLeft,
      matChevronRight,
      matDelete,
      matMovie,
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

  formatFileSize(bytes?: number): string {
    if (!bytes) return '—';
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(1)} MB`;
  }
}
