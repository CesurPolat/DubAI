import { Component, NgZone, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matAutoAwesome,
  matClose,
  matDownload,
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
import type { McpServerStatus } from '../../../../../../electron/services/mcp-server.service';

@Component({
  selector: 'app-studio-topbar',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matAutoAwesome,
      matClose,
      matDownload,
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

  async copyMcpUrl(): Promise<void> {
    const url = this.mcpStatus()?.url;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      this.mcpCopied.set(true);
      setTimeout(() => this.mcpCopied.set(false), 1800);
    } catch {
      // Clipboard may be unavailable in non-focused context
    }
  }

  onProjectNameChange(name: string): void {
    this.store.updateActiveProjectMeta({ name });
  }

  onSourceLangChange(sourceLang: string): void {
    this.store.updateActiveProjectMeta({ sourceLang });
  }

  onTargetLangChange(targetLang: string): void {
    this.store.updateActiveProjectMeta({ targetLang });
  }
}
