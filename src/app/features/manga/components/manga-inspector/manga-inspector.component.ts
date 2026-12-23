import { Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';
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
import { I18nService } from '../../../../core/services/i18n.service';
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
  imports: [CommonModule, FormsModule, RouterLink, TranslatePipe, NgIcon],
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
  private readonly i18n = inject(I18nService);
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
    const opt = this.inputMaxEdgeOptions.find((o) => o.value === val);
    return opt ? this.inputEdgeDesc(opt) : '';
  }

  inputEdgeLabel(opt: { value: number; label: string }): string {
    const key = `manga.inspector.inputEdge.${opt.value}.label`;
    const translated = this.i18n.instant(key);
    return translated !== key ? translated : opt.label;
  }

  inputEdgeDesc(opt: { value: number; desc: string }): string {
    const key = `manga.inspector.inputEdge.${opt.value}.desc`;
    const translated = this.i18n.instant(key);
    return translated !== key ? translated : opt.desc;
  }

  stylePresetName(id: string, fallback: string): string {
    const key = `manga.inspector.styles.${id}.name`;
    const translated = this.i18n.instant(key);
    return translated !== key ? translated : fallback;
  }

  stylePresetSubtitle(id: string, fallback: string): string {
    const key = `manga.inspector.styles.${id}.subtitle`;
    const translated = this.i18n.instant(key);
    return translated !== key ? translated : fallback;
  }

  openRouterModelLabel(model: { id: string; label: string }): string {
    return model.label
      .replace(' — Önerilen', this.i18n.instant('manga.inspector.openrouterModels.recommendedSuffix'))
      .replace(' (En Yeni)', this.i18n.instant('manga.inspector.openrouterModels.latestSuffix'));
  }

  versionTooltip(ver: { versionNumber: number; styleName: string; baseMode: MangaRevisionBaseMode }): string {
    const suffixKey =
      ver.baseMode === 'hybrid'
        ? 'manga.inspector.versions.modeHybrid'
        : ver.baseMode === 'active-version'
          ? 'manga.inspector.versions.modeRevision'
          : 'manga.inspector.versions.modeOriginal';
    return `v${ver.versionNumber} · ${ver.styleName}${this.i18n.instant(suffixKey)}`;
  }

  describePinRegion(xPct: number, yPct: number): string {
    const v =
      yPct < 33
        ? this.i18n.instant('manga.inspector.pins.regionTop')
        : yPct > 66
          ? this.i18n.instant('manga.inspector.pins.regionBottom')
          : this.i18n.instant('manga.inspector.pins.regionMiddle');
    const h =
      xPct < 33
        ? this.i18n.instant('manga.inspector.pins.regionLeft')
        : xPct > 66
          ? this.i18n.instant('manga.inspector.pins.regionRight')
          : this.i18n.instant('manga.inspector.pins.regionCenter');
    if (xPct >= 33 && xPct <= 66 && yPct >= 33 && yPct <= 66) {
      return this.i18n.instant('manga.inspector.pins.regionExactCenter');
    }
    return this.i18n.instant('manga.inspector.pins.regionFormat', { h, v });
  }

  activeBaseMode(): MangaRevisionBaseMode {
    const pg = this.store.activePage();
    if (!pg?.versions?.length) return 'original';
    return pg.revisionBaseMode || 'hybrid';
  }

  baseModeDescription(): string {
    const mode = this.activeBaseMode();
    const version = this.store.activePageVersion()?.versionNumber ?? 1;
    if (mode === 'hybrid') {
      return this.i18n.instant('manga.inspector.baseMode.descHybrid', { version });
    }
    if (mode === 'active-version') {
      return this.i18n.instant('manga.inspector.baseMode.descActiveVersion', { version });
    }
    return this.i18n.instant('manga.inspector.baseMode.descOriginal');
  }

  activeActionLabel(): string {
    const pg = this.store.activePage();
    const ver = this.store.activePageVersion();
    if (!pg || !ver) return this.i18n.instant('manga.inspector.footer.colorizeActive');
    const mode = this.activeBaseMode();
    if (mode === 'original') return this.i18n.instant('manga.inspector.footer.reviseOriginal');
    if (mode === 'hybrid') {
      return this.i18n.instant('manga.inspector.footer.reviseHybrid', { version: ver.versionNumber });
    }
    return this.i18n.instant('manga.inspector.footer.reviseVersion', { version: ver.versionNumber });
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
