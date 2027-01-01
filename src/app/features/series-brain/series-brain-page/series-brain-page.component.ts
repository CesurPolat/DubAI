import { Component, DestroyRef, OnInit, computed, effect, inject, signal } from '@angular/core';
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
import type { SeriesGoldenRefEntry, VoiceprintEntry } from '../../../../../electron/services/dubbing.service';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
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
  private readonly bridge = inject(ElectronBridgeService);
  private readonly destroyRef = inject(DestroyRef);

  readonly goldenRefs = signal<SeriesGoldenRefEntry[]>([]);
  readonly voiceprints = signal<VoiceprintEntry[]>([]);
  readonly voiceMemoryLoading = signal(false);
  readonly voiceMemoryError = signal('');
  readonly deletingVoiceMemory = signal(false);
  readonly playingRef = signal('');
  readonly refPlaybackError = signal(false);
  private audio?: HTMLAudioElement;
  private readonly voiceMemoryRevision = signal(0);
  private readonly voiceMemorySeriesId = computed(() =>
    this.store.activeTab() === 'voiceMemory' ? this.store.activeSeries()?.id : undefined
  );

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
    this.destroyRef.onDestroy(() => this.stopReferencePlayback());
    effect((onCleanup) => {
      const seriesId = this.voiceMemorySeriesId();
      this.voiceMemoryRevision();
      this.stopReferencePlayback();
      this.refPlaybackError.set(false);
      this.voiceMemoryError.set('');
      this.goldenRefs.set([]);
      this.voiceprints.set([]);
      this.voiceMemoryLoading.set(Boolean(seriesId && this.bridge.isElectron));
      if (!seriesId || !this.bridge.isElectron) return;

      let active = true;
      onCleanup(() => { active = false; });
      void Promise.allSettled([
        this.bridge.listSeriesGoldenRefs(seriesId),
        this.bridge.listVoiceprints({ seriesId })
      ]).then(([refs, prints]) => {
        if (!active) return;
        if (refs.status === 'fulfilled') this.goldenRefs.set(refs.value);
        if (prints.status === 'fulfilled') this.voiceprints.set(prints.value);
        if (refs.status === 'rejected' || prints.status === 'rejected') {
          this.voiceMemoryError.set('voiceMemory.loadError');
        }
        this.voiceMemoryLoading.set(false);
      });
    });
    effect(() => {
      const active = this.store.activeSeries();
      this.notesDraft.set(active?.notes || '');
    });
  }

  ngOnInit(): void {
    void this.store.refreshList(true);
  }

  reloadVoiceMemory(): void {
    this.voiceMemoryRevision.update((revision) => revision + 1);
  }

  async toggleReferencePlayback(entry: SeriesGoldenRefEntry): Promise<void> {
    const stop = this.playingRef() === entry.path;
    this.stopReferencePlayback();
    this.refPlaybackError.set(false);
    if (stop) return;

    const audio = this.audio = new Audio(this.bridge.getMediaUrl(entry.path));
    this.playingRef.set(entry.path);
    audio.onended = () => this.stopReferencePlayback();
    try {
      await audio.play();
    } catch {
      if (this.audio !== audio) return;
      this.stopReferencePlayback();
      this.refPlaybackError.set(true);
    }
  }

  private stopReferencePlayback(): void {
    if (this.audio) {
      this.audio.onended = null;
      this.audio.pause();
      this.audio = undefined;
    }
    this.playingRef.set('');
  }

  async deleteGoldenRef(entry: SeriesGoldenRefEntry): Promise<void> {
    const seriesId = this.voiceMemorySeriesId();
    if (!seriesId) return;
    if (this.playingRef() === entry.path) this.stopReferencePlayback();
    await this.deleteVoiceMemory(seriesId, () => this.bridge.deleteSeriesGoldenRef(seriesId, entry.speakerKey));
  }

  async deleteVoiceprint(entry: VoiceprintEntry): Promise<void> {
    const seriesId = this.voiceMemorySeriesId();
    if (!seriesId) return;
    await this.deleteVoiceMemory(seriesId, () => this.bridge.deleteVoiceprint({
      seriesId, scope: 'series', speakerName: entry.name
    }));
  }

  private async deleteVoiceMemory(seriesId: string, remove: () => Promise<boolean>): Promise<void> {
    if (this.deletingVoiceMemory()) return;
    this.deletingVoiceMemory.set(true);
    this.voiceMemoryError.set('');
    try {
      await remove();
      if (seriesId === this.voiceMemorySeriesId()) this.reloadVoiceMemory();
    } catch {
      if (seriesId === this.voiceMemorySeriesId()) this.voiceMemoryError.set('voiceMemory.deleteError');
    } finally {
      this.deletingVoiceMemory.set(false);
    }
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
