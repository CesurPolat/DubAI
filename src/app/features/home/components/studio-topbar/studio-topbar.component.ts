import { Component, HostListener, NgZone, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matAutoAwesome,
  matCheck,
  matClose,
  matDelete,
  matDownload,
  matEdit,
  matExpandMore,
  matFolderOpen,
  matGraphicEq,
  matHub,
  matPalette,
  matPause,
  matPlayArrow,
  matRecordVoiceOver,
  matSettings,
  matSubtitles,
  matTranslate,
  matUploadFile
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { SeriesBrainStoreService } from '../../../../core/services/series-brain-store.service';
import { ElectronBridgeService } from '../../../../core/services/electron-bridge.service';
import { LANGUAGE_OPTIONS } from '../../../../core/models/workspace.models';
import { UsagePillComponent } from '../../../../shared/components/usage-pill/usage-pill.component';
import type { McpServerStatus } from '../../../../../../electron/services/mcp-server.service';

@Component({
  selector: 'app-studio-topbar',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, NgIcon, UsagePillComponent],
  providers: [
    provideIcons({
      matAdd,
      matAutoAwesome,
      matCheck,
      matClose,
      matDelete,
      matDownload,
      matEdit,
      matExpandMore,
      matFolderOpen,
      matGraphicEq,
      matHub,
      matPalette,
      matPause,
      matPlayArrow,
      matRecordVoiceOver,
      matSettings,
      matSubtitles,
      matTranslate,
      matUploadFile
    })
  ],
  templateUrl: './studio-topbar.component.html'
})
export class StudioTopbarComponent implements OnInit, OnDestroy {
  readonly store = inject(WorkspaceStoreService);
  readonly seriesBrain = inject(SeriesBrainStoreService);
  private readonly bridge = inject(ElectronBridgeService);
  private readonly zone = inject(NgZone);
  readonly languages = LANGUAGE_OPTIONS;

  readonly mcpStatus = signal<McpServerStatus | null>(null);
  readonly mcpCopied = signal<boolean>(false);
  readonly projectMenuOpen = signal<boolean>(false);
  readonly exportMenuOpen = signal<boolean>(false);
  readonly creatingProject = signal<boolean>(false);
  readonly renamingProjectId = signal<string | null>(null);
  newProjectName = '';
  renameProjectValue = '';

  readonly linkedSeriesName = computed(() => {
    const sid = this.store.activeProject().seriesId;
    if (!sid) return null;
    return this.seriesBrain.seriesList().find((s) => s.id === sid)?.name ?? null;
  });

  readonly isTranslatedComplete = computed(() => {
    const stats = this.store.completionStats();
    return stats.total > 0 && stats.translated >= stats.total;
  });

  readonly hasSpeakersAnalyzed = computed(() => {
    const segs = this.store.activeProject().segments;
    return segs.some((s) => s.speaker && s.speaker !== 'Bilinmiyor' && s.speaker !== 'Konuşmacı 1');
  });

  readonly isUvrReady = computed(() => Boolean(this.store.activeMedia()?.instrumentalUrl));

  readonly isDubReady = computed(() => {
    const stats = this.store.completionStats();
    return stats.total > 0 && stats.dubbed > 0;
  });

  private unsubMcpStatus?: () => void;

  ngOnInit(): void {
    void this.seriesBrain.refreshList(false);
    void this.bridge.mcpGetStatus().then((status) => {
      if (status) this.mcpStatus.set(status);
    });
    this.unsubMcpStatus = this.bridge.onMcpStatus((status) => {
      this.zone.run(() => this.mcpStatus.set(status));
    });
  }

  ngOnDestroy(): void {
    this.unsubMcpStatus?.();
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.projectMenuOpen()) this.projectMenuOpen.set(false);
    if (this.exportMenuOpen()) this.exportMenuOpen.set(false);
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.projectMenuOpen.set(false);
    this.exportMenuOpen.set(false);
    this.creatingProject.set(false);
    this.renamingProjectId.set(null);
  }

  toggleProjectMenu(event: Event): void {
    event.stopPropagation();
    this.exportMenuOpen.set(false);
    this.projectMenuOpen.set(!this.projectMenuOpen());
  }

  toggleExportMenu(event: Event): void {
    event.stopPropagation();
    this.projectMenuOpen.set(false);
    this.exportMenuOpen.set(!this.exportMenuOpen());
  }

  selectProject(projectId: string): void {
    this.store.selectProject(projectId);
    this.projectMenuOpen.set(false);
  }

  startNewProject(event: Event): void {
    event.stopPropagation();
    this.renamingProjectId.set(null);
    this.creatingProject.set(true);
    this.newProjectName = '';
  }

  confirmNewProject(): void {
    const trimmed = this.newProjectName.trim();
    if (trimmed) {
      this.store.createProject(trimmed);
    }
    this.creatingProject.set(false);
    this.newProjectName = '';
  }

  startRenameProject(event: Event, projectId: string, currentName: string): void {
    event.stopPropagation();
    this.creatingProject.set(false);
    this.renamingProjectId.set(projectId);
    this.renameProjectValue = currentName;
  }

  confirmRenameProject(projectId: string): void {
    const trimmed = this.renameProjectValue.trim();
    if (trimmed) {
      this.store.renameProject(projectId, trimmed);
    }
    this.renamingProjectId.set(null);
    this.renameProjectValue = '';
  }

  onDeleteProject(event: Event, projectId: string): void {
    event.stopPropagation();
    this.store.deleteProject(projectId);
  }

  onOpenProjectFolder(event: Event, projectId?: string): void {
    event.stopPropagation();
    this.store.openProjectFolder(projectId);
  }

  onSourceLangChange(sourceLang: string): void {
    this.store.updateActiveProjectMeta({ sourceLang });
  }

  onTargetLangChange(targetLang: string): void {
    this.store.updateActiveProjectMeta({ targetLang });
  }

  async copyMcpUrl(): Promise<void> {
    const url = this.mcpStatus()?.url;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      this.mcpCopied.set(true);
      setTimeout(() => this.mcpCopied.set(false), 1800);
    } catch {
      // Ignore clipboard error
    }
  }
}
