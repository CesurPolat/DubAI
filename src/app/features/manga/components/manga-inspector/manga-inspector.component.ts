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
  MangaProvider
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

  selectProvider(provider: MangaProvider): void {
    this.store.updateSettings({ provider });
  }

  activeInputResDesc(): string {
    const val = this.store.activeChapter().settings.inputMaxEdge ?? 1280;
    return this.inputMaxEdgeOptions.find((o) => o.value === val)?.desc || '';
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
