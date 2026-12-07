import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matAutoAwesome,
  matAutoFixHigh,
  matBook,
  matDelete,
  matHub,
  matImage,
  matMenuBook,
  matMovie,
  matPalette,
  matPerson,
  matPlace,
  matPublic,
  matSearch,
  matSettings,
  matUploadFile
} from '@ng-icons/material-icons/baseline';
import { SeriesBrainStoreService } from '../../../core/services/series-brain-store.service';
import { AiAgentStoreService } from '../../../core/services/ai-agent-store.service';
import { AI_VOICES } from '../../../core/models/workspace.models';
import type {
  SeriesCharacter,
  SeriesGlossaryItem
} from '../../../../../electron/services/series-brain.service';

@Component({
  selector: 'app-series-brain-page',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matAutoAwesome,
      matAutoFixHigh,
      matBook,
      matDelete,
      matHub,
      matImage,
      matMenuBook,
      matMovie,
      matPalette,
      matPerson,
      matPlace,
      matPublic,
      matSearch,
      matSettings,
      matUploadFile
    })
  ],
  templateUrl: './series-brain-page.component.html'
})
export class SeriesBrainPageComponent implements OnInit {
  readonly store = inject(SeriesBrainStoreService);
  readonly agent = inject(AiAgentStoreService);
  readonly voices = AI_VOICES;

  // Create series form
  readonly newSeriesName = signal<string>('');
  readonly newSeriesDesc = signal<string>('');

  // Selected character card
  readonly selectedCharId = signal<string | null>(null);
  readonly newRelTarget = signal<string>('');
  readonly newRelFormality = signal<'sen' | 'siz'>('sen');
  readonly newRelNote = signal<string>('');

  // New glossary item form
  readonly newGlossarySource = signal<string>('');
  readonly newGlossaryTarget = signal<string>('');
  readonly newGlossaryCategory = signal<SeriesGlossaryItem['category']>('skill');
  readonly newGlossaryNote = signal<string>('');

  // New location form
  readonly newLocName = signal<string>('');
  readonly newLocAtmosphere = signal<string>('');
  readonly newLocPalette = signal<string>('');

  // LN import & RAG test
  readonly importVolumeTag = signal<string>('');
  readonly ragTestQuery = signal<string>('');
  readonly ragTestVolume = signal<string>('');
  readonly isLnDragOver = signal<boolean>(false);
  private lnDragDepth = 0;

  ngOnInit(): void {
    void this.store.refreshList(true);
  }

  async onCreateSeries(): Promise<void> {
    const name = this.newSeriesName().trim();
    if (!name) return;
    const created = await this.store.createSeries(name, this.newSeriesDesc());
    if (created) {
      this.newSeriesName.set('');
      this.newSeriesDesc.set('');
      this.selectedCharId.set(null);
    }
  }

  onAddCharacter(): void {
    const chr = this.store.addCharacter('Yeni Karakter');
    if (chr) {
      this.selectedCharId.set(chr.id);
    }
  }

  updateAliasesText(chr: SeriesCharacter, raw: string): void {
    const aliases = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    this.store.updateCharacter(chr.id, { aliases });
  }

  updateVisualField(
    chr: SeriesCharacter,
    field: keyof SeriesCharacter['visual'],
    value: string
  ): void {
    this.store.updateCharacter(chr.id, {
      visual: { ...chr.visual, [field]: value }
    });
  }

  addRelation(chr: SeriesCharacter): void {
    const target = this.newRelTarget().trim();
    if (!target) return;
    const relations = [
      ...chr.relations,
      {
        targetName: target,
        formality: this.newRelFormality(),
        note: this.newRelNote().trim() || undefined
      }
    ];
    this.store.updateCharacter(chr.id, { relations });
    this.newRelTarget.set('');
    this.newRelNote.set('');
  }

  removeRelation(chr: SeriesCharacter, idx: number): void {
    const relations = chr.relations.filter((_, i) => i !== idx);
    this.store.updateCharacter(chr.id, { relations });
  }

  onAddGlossary(): void {
    if (!this.newGlossarySource().trim() || !this.newGlossaryTarget().trim()) return;
    this.store.addGlossaryItem(
      this.newGlossarySource(),
      this.newGlossaryTarget(),
      this.newGlossaryCategory(),
      this.newGlossaryNote()
    );
    this.newGlossarySource.set('');
    this.newGlossaryTarget.set('');
    this.newGlossaryNote.set('');
  }

  onAddLocation(): void {
    if (!this.newLocName().trim()) return;
    this.store.addLocation(this.newLocName(), this.newLocAtmosphere(), this.newLocPalette());
    this.newLocName.set('');
    this.newLocAtmosphere.set('');
    this.newLocPalette.set('');
  }

  onResearchSeriesOnline(seriesName: string): void {
    void this.agent.openWithPrompt(
      `"${seriesName}" serisi için AniList ve web üzerinden ana karakterleri (saç/göz/kıyafet renkleri, kişilik, konuşma tarzı, sen/siz ilişkileri), önemli terimler sözlüğünü ve mekanları araştırıp Seri Hafızasına kaydet. Mümkünse ana karakterlerin AniList referans görsellerini de indir.`
    );
  }

  onLnDragEnter(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.store.busyAction()) return;
    this.lnDragDepth++;
    this.isLnDragOver.set(true);
  }

  onLnDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = this.store.busyAction() ? 'none' : 'copy';
    }
    if (!this.store.busyAction() && !this.isLnDragOver()) {
      this.isLnDragOver.set(true);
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
    if (this.store.busyAction()) return;

    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length === 0) return;
    await this.store.importDroppedDocuments(files, this.importVolumeTag());
  }
}
