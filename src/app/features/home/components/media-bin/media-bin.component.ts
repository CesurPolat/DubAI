import { TranslatePipe } from '@ngx-translate/core';
import { Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matAudiotrack,
  matChevronLeft,
  matChevronRight,
  matDelete,
  matEdit,
  matFolder,
  matFolderOpen,
  matLink,
  matMovie,
  matUploadFile
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { formatShortTime } from '../../../../core/models/workspace.models';

@Component({
  selector: 'app-media-bin',
  standalone: true,
  imports: [TranslatePipe, CommonModule, FormsModule, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matAudiotrack,
      matChevronLeft,
      matChevronRight,
      matDelete,
      matEdit,
      matFolder,
      matFolderOpen,
      matLink,
      matMovie,
      matUploadFile
    })
  ],
  templateUrl: './media-bin.component.html'
})
export class MediaBinComponent {
  readonly store = inject(WorkspaceStoreService);
  readonly isDragOver = signal<boolean>(false);
  readonly creatingProject = signal<boolean>(false);
  readonly renamingProjectId = signal<string | null>(null);
  newProjectName = '';
  renameProjectValue = '';

  readonly formatShortTime = formatShortTime;

  startNewProject(): void {
    this.renamingProjectId.set(null);
    this.creatingProject.set(true);
    this.newProjectName = '';
  }

  confirmNewProject(): void {
    if (!this.newProjectName.trim()) {
      this.creatingProject.set(false);
      return;
    }
    this.store.createProject(this.newProjectName);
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

  cancelRenameProject(): void {
    this.renamingProjectId.set(null);
    this.renameProjectValue = '';
  }

  onOpenProjectFolder(event: Event, projectId?: string): void {
    event.stopPropagation();
    this.store.openProjectFolder(projectId);
  }

  onDeleteProject(event: Event, projectId: string): void {
    event.stopPropagation();
    this.store.deleteProject(projectId);
  }

  onDeleteMedia(event: Event, mediaId: string): void {
    event.stopPropagation();
    this.store.deleteMediaAsset(mediaId);
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      this.store.importDroppedFile(file);
    }
  }
}
