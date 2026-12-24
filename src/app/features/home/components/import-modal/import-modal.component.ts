import { I18nService } from '../../../../core/services/i18n.service';
import { TranslatePipe } from '@ngx-translate/core';
import { Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matClose,
  matFolderOpen,
  matLink,
  matUploadFile
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { LoadingComponent } from '../../../../shared/components/loading/loading.component';
import { formatUserFacingError } from '../../../../../../shared/error-format';

@Component({
  selector: 'app-import-modal',
  standalone: true,
  imports: [TranslatePipe, CommonModule, FormsModule, NgIcon, LoadingComponent],
  providers: [
    provideIcons({
      matClose,
      matFolderOpen,
      matLink,
      matUploadFile
    })
  ],
  templateUrl: './import-modal.component.html'
})
export class ImportModalComponent {
  private readonly i18n = inject(I18nService);
  readonly store = inject(WorkspaceStoreService);

  readonly activeTab = signal<'url' | 'local'>('url');
  readonly isLoading = signal<boolean>(false);
  readonly errorMessage = signal<string>('');
  readonly isDragOver = signal<boolean>(false);

  urlInput = '';

  close(): void {
    if (this.isLoading()) return;
    this.errorMessage.set('');
    this.store.importModalOpen.set(false);
  }

  async submitUrl(): Promise<void> {
    const trimmed = this.urlInput.trim();
    if (!trimmed) {
      this.errorMessage.set(this.i18n.instant('importModal.feedback.invalidUrl'));
      return;
    }

    this.isLoading.set(true);
    this.errorMessage.set('');
    try {
      await this.store.importFromUrl(trimmed);
      this.urlInput = '';
      this.store.importModalOpen.set(false);
    } catch (err) {
      const error = formatUserFacingError(err, this.i18n.instant('importModal.feedback.metadataFailed'));
      if (error.isAbort) this.store.statusMessage.set(this.i18n.instant('studio.feedback.cancelled'));
      else this.errorMessage.set(error.message);
    } finally {
      this.isLoading.set(false);
    }
  }

  async pickLocalDialog(): Promise<void> {
    this.errorMessage.set('');
    try {
      const asset = await this.store.importLocalViaDialog();
      if (asset) {
        this.store.importModalOpen.set(false);
      } else {
        this.errorMessage.set(this.store.errorMessage());
      }
    } catch (err) {
      const error = formatUserFacingError(err, this.i18n.instant('importModal.feedback.fileSelectionFailed'));
      if (error.isAbort) this.store.statusMessage.set(this.i18n.instant('studio.feedback.cancelled'));
      else this.errorMessage.set(error.message);
    }
  }

  async onFileInputSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) {
      this.store.importModalOpen.set(false);
      try {
        await this.store.importDroppedFile(file);
      } catch {
        // Surfaced via store.errorMessage
      }
    }
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver.set(false);
  }

  async onDrop(event: DragEvent): Promise<void> {
    event.preventDefault();
    this.isDragOver.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      this.store.importModalOpen.set(false);
      try {
        await this.store.importDroppedFile(file);
      } catch {
        // Surfaced via store.errorMessage
      }
    }
  }
}
