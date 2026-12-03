import { Component, inject } from '@angular/core';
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

  selectProvider(provider: MangaProvider): void {
    this.store.updateSettings({ provider });
  }

  activeInputResDesc(): string {
    const val = this.store.activeChapter().settings.inputMaxEdge ?? 1280;
    return this.inputMaxEdgeOptions.find((o) => o.value === val)?.desc || '';
  }
}
