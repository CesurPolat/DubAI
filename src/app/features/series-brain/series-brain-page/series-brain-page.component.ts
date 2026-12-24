import { Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matDelete,
  matDescription,
  matFolderOpen,
  matGraphicEq,
  matHub,
  matImage,
  matMenuBook,
  matMovie,
  matPalette,
  matPerson,
  matPlace,
  matPublic,
  matSave,
  matSearch,
  matSettings,
  matUploadFile
} from '@ng-icons/material-icons/baseline';
import { I18nService } from '../../../core/services/i18n.service';
import { SeriesBrainStoreService } from '../../../core/services/series-brain-store.service';

@Component({
  selector: 'app-series-brain-page',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, TranslatePipe, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matDelete,
      matDescription,
      matFolderOpen,
      matGraphicEq,
      matHub,
      matImage,
      matMenuBook,
      matMovie,
      matPalette,
      matPerson,
      matPlace,
      matPublic,
      matSave,
      matSearch,
      matSettings,
      matUploadFile
    })
  ],
  templateUrl: './series-brain-page.component.html'
})
export class SeriesBrainPageComponent implements OnInit {
  readonly store = inject(SeriesBrainStoreService);
  private readonly i18n = inject(I18nService);

  // Create series form
  readonly newSeriesName = signal<string>('');
  readonly newSeriesDesc = signal<string>('');

  // Wiki search & filter
  readonly wikiQuery = signal<string>('');
  readonly wikiFilter = signal<'all' | 'character' | 'location'>('all');

  // Series notes
  readonly notesDraft = signal<string>('');
  readonly notesMaxChars = 2500;
  readonly notesDirty = computed(() => {
    const saved = (this.store.activeSeries()?.notes || '').trim();
    return this.notesDraft().trim() !== saved;
  });

  // LN import & RAG test
  readonly importVolumeTag = signal<string>('');
  readonly ragTestQuery = signal<string>('');
  readonly ragTestVolume = signal<string>('');
  readonly isLnDragOver = signal<boolean>(false);
  private lnDragDepth = 0;

  constructor() {
    effect(() => {
      const active = this.store.activeSeries();
      this.notesDraft.set(active?.notes || '');
    });
  }

  ngOnInit(): void {
    void this.store.refreshList(true);
  }

  onInsertGlossaryTemplate(): void {
    const template = this.i18n.instant('seriesBrain.notes.templateContent');
    this.notesDraft.update((draft) =>
      (draft.trim() ? draft + '\n\n' + template : template).slice(0, this.notesMaxChars)
    );
  }

  async onSaveNotes(): Promise<void> {
    if (this.store.savingNotes() || !this.notesDirty()) return;
    await this.store.saveNotes(this.notesDraft());
  }

  async onCreateSeries(): Promise<void> {
    const name = this.newSeriesName().trim();
    if (!name) return;
    const created = await this.store.createSeries(name, this.newSeriesDesc());
    if (created) {
      this.newSeriesName.set('');
      this.newSeriesDesc.set('');
    }
  }

  onWikiSearch(): void {
    void this.store.searchWiki(this.wikiQuery(), this.wikiFilter());
  }

  setWikiFilter(filter: 'all' | 'character' | 'location'): void {
    this.wikiFilter.set(filter);
    void this.store.searchWiki(this.wikiQuery(), filter);
  }

  onLnDragEnter(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.lnDragDepth++;
    this.isLnDragOver.set(true);
  }

  onLnDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  }

  onLnDragLeave(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.lnDragDepth = Math.max(0, this.lnDragDepth - 1);
    if (this.lnDragDepth === 0) {
      this.isLnDragOver.set(false);
    }
  }

  async onLnDrop(event: DragEvent): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    this.lnDragDepth = 0;
    this.isLnDragOver.set(false);
    const files = Array.from(event.dataTransfer?.files || []);
    const paths = files
      .map((f) => {
        const direct = (f as File & { path?: string }).path;
        if (direct) return direct;
        return typeof window.API?.GetPathForFile === 'function'
          ? window.API.GetPathForFile(f)
          : '';
      })
      .filter((p): p is string => Boolean(p));

    if (paths.length > 0) {
      await this.store.importDroppedDocuments(paths, this.importVolumeTag());
    }
  }
}
