import { TranslatePipe } from '@ngx-translate/core';
import { Component, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matArrowBack,
  matDelete,
  matDownload,
  matSearch,
  matTranslate
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../core/services/workspace-store.service';
import { PipelineDrawerComponent } from '../pipeline-drawer.component';
import {
  AI_VOICES,
  SegmentStatus,
  formatSrtTimestamp
} from '../../../core/models/workspace.models';

@Component({
  selector: 'app-subtitle-editor-page',
  standalone: true,
  imports: [TranslatePipe, CommonModule, FormsModule, RouterLink, NgIcon, PipelineDrawerComponent],
  providers: [
    provideIcons({
      matAdd,
      matArrowBack,
      matDelete,
      matDownload,
      matSearch,
      matTranslate
    })
  ],
  templateUrl: './subtitle-editor-page.component.html',
  styleUrl: './subtitle-editor-page.component.css'
})
export class SubtitleEditorPageComponent {
  readonly store = inject(WorkspaceStoreService);
  readonly voices = AI_VOICES;
  readonly formatSrtTimestamp = formatSrtTimestamp;

  readonly searchQuery = signal<string>('');
  readonly statuses = ['all', 'draft', 'translated', 'dubbed'] as const;
  readonly statusFilter = signal<'all' | SegmentStatus>('all');

  readonly filteredSegments = computed(() => {
    const query = this.searchQuery().trim().toLowerCase();
    const status = this.statusFilter();
    return this.store.activeProject().segments.filter((seg) => {
      if (status !== 'all' && seg.status !== status) return false;
      if (!query) return true;
      return (
        seg.originalText.toLowerCase().includes(query) ||
        seg.translatedText.toLowerCase().includes(query) ||
        seg.speaker.toLowerCase().includes(query)
      );
    });
  });
}
