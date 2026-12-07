import { Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matAutoFixHigh,
  matCheckCircle,
  matClose,
  matDeleteOutline,
  matErrorOutline,
  matFolderOpen,
  matHub,
  matImage,
  matPalette,
  matPeople,
  matPushPin,
  matRefresh,
  matSettings,
  matTune
} from '@ng-icons/material-icons/baseline';
import { MangaStoreService } from '../../../../core/services/manga-store.service';
import {
  MANGA_INPUT_MAX_EDGE_OPTIONS,
  MANGA_OPENROUTER_MODELS,
  MANGA_STYLE_PRESETS,
  MangaProvider,
  MangaRevisionBaseMode
} from '../../../../core/models/manga.models';

@Component({
  selector: 'app-manga-inspector',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matAutoFixHigh,
      matCheckCircle,
      matClose,
      matDeleteOutline,
      matErrorOutline,
      matFolderOpen,
      matHub,
      matImage,
      matPalette,
      matPeople,
      matPushPin,
      matRefresh,
      matSettings,
      matTune
    })
  ],
  templateUrl: './manga-inspector.component.html'
})
export class MangaInspectorComponent {
  readonly store = inject(MangaStoreService);
  readonly stylePresets = MANGA_STYLE_PRESETS;
  readonly openRouterModels = MANGA_OPENROUTER_MODELS;
  readonly inputMaxEdgeOptions = MANGA_INPUT_MAX_EDGE_OPTIONS;
  readonly isDragOverPromptRef = signal<boolean>(false);
  readonly dragOverCharId = signal<string | null>(null);
  readonly showFullRagPrompt = signal<boolean>(false);

  hasAnySentRefImage(): boolean {
    const tr = this.store.activePageRagTrace();
    if (!tr) return false;
    return (
      tr.sentSceneRefs.length > 0 ||
      tr.sentCharacterRefs.some((c) => !!c.referenceImagePath)
    );
  }

  selectProvider(provider: MangaProvider): void {
    this.store.updateSettings({ provider });
  }

  activeInputResDesc(): string {
    const val = this.store.activeChapter().settings.inputMaxEdge ?? 1280;
    return this.inputMaxEdgeOptions.find((o) => o.value === val)?.desc || '';
  }

  activeBaseMode(): MangaRevisionBaseMode {
    const pg = this.store.activePage();
    if (!pg?.versions?.length) return 'original';
    return pg.revisionBaseMode || 'hybrid';
  }

  baseModeDescription(): string {
    const mode = this.activeBaseMode();
    const verNum = this.store.activePageVersion()?.versionNumber ?? 1;
    if (mode === 'hybrid') {
      return `v${verNum} renk/ışık bazı + Orijinal S/B çizgi & metin çapası birlikte gönderilir.`;
    }
    if (mode === 'active-version') {
      return `Doğrudan v${verNum} düzenlenir; mevcut renkler korunur, yalnızca pin/notlar değişir.`;
    }
    return 'Siyah-beyaz orijinalden sıfırdan yeni bir renkli sürüm üretilir.';
  }

  activeActionLabel(): string {
    const pg = this.store.activePage();
    const ver = this.store.activePageVersion();
    if (!pg || !ver) return 'Aktif Sayfayı Renklendir';
    const mode = this.activeBaseMode();
    if (mode === 'original') return 'Orijinalden Yeni Sürüm Üret';
    if (mode === 'hybrid') return `v${ver.versionNumber} + Orijinal ile Revize Et`;
    return `v${ver.versionNumber} Üzerinden Revize Et`;
  }

  isExtraVersionRef(versionId: string): boolean {
    const pg = this.store.activePage();
    return !!pg?.extraRefVersionIds?.includes(versionId);
  }

  onPromptRefDragOver(event: DragEvent): void {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    this.isDragOverPromptRef.set(true);
    this.store.isRefDropActive.set(true);
  }

  onPromptRefDragLeave(event: DragEvent): void {
    const current = event.currentTarget as HTMLElement | null;
    if (current?.contains(event.relatedTarget as Node | null)) return;
    this.isDragOverPromptRef.set(false);
    this.store.isRefDropActive.set(false);
  }

  onPromptRefDrop(event: DragEvent): void {
    event.preventDefault();
    this.isDragOverPromptRef.set(false);
    this.store.isRefDropActive.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      this.store.setCustomPromptReferenceFromFile(file);
    }
  }

  onCharRefDragOver(event: DragEvent, charId: string): void {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    this.dragOverCharId.set(charId);
    this.store.isRefDropActive.set(true);
  }

  onCharRefDragLeave(event: DragEvent, charId: string): void {
    const current = event.currentTarget as HTMLElement | null;
    if (current?.contains(event.relatedTarget as Node | null)) return;
    if (this.dragOverCharId() === charId) {
      this.dragOverCharId.set(null);
    }
    this.store.isRefDropActive.set(false);
  }

  onCharRefDrop(event: DragEvent, charId: string): void {
    event.preventDefault();
    if (this.dragOverCharId() === charId) {
      this.dragOverCharId.set(null);
    }
    this.store.isRefDropActive.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      this.store.setCharacterReferenceFromFile(charId, file);
    }
  }
}
