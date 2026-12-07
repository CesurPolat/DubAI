import { Component, OnInit, inject } from '@angular/core';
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
import { AiAgentStoreService } from '../../../../core/services/ai-agent-store.service';
import { LANGUAGE_OPTIONS } from '../../../../core/models/workspace.models';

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
export class StudioTopbarComponent implements OnInit {
  readonly store = inject(WorkspaceStoreService);
  readonly seriesBrain = inject(SeriesBrainStoreService);
  readonly agent = inject(AiAgentStoreService);
  readonly languages = LANGUAGE_OPTIONS;

  ngOnInit(): void {
    void this.seriesBrain.refreshList(false);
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
