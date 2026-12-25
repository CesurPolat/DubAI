import { NgClass } from '@angular/common';
import { Component, TemplateRef, ViewChild, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { matVisibility, matVisibilityOff } from '@ng-icons/material-icons/baseline';
import { TranslatePipe } from '@ngx-translate/core';
import type { AppConfigSummary } from '../../../core/models/workspace.models';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import { I18nService } from '../../../core/services/i18n.service';

@Component({
  selector: 'app-settings-api-key-fields',
  standalone: true,
  imports: [NgClass, FormsModule, NgIcon, TranslatePipe],
  providers: [provideIcons({ matVisibility, matVisibilityOff })],
  templateUrl: './settings-api-key-fields.component.html'
})
export class SettingsApiKeyFieldsComponent {
  @ViewChild('content', { static: true }) readonly content!: TemplateRef<unknown>;

  private readonly bridge = inject(ElectronBridgeService);
  private readonly i18n = inject(I18nService);

  readonly config = input<AppConfigSummary | null>(null);
  readonly reloadConfig = input.required<() => Promise<void>>();
  readonly feedback = output<string>();
  readonly errorFeedback = output<string>();

  readonly showTokenInput = signal<boolean>(false);
  readonly showOpenRouterTokenInput = signal<boolean>(false);

  newToken = '';
  newOpenRouterToken = '';

  async saveToken(): Promise<void> {
    const trimmed = this.newToken.trim();
    if (!trimmed) return;
    if (!/^[\x21-\x7E]+$/.test(trimmed)) {
      this.errorFeedback.emit(this.i18n.instant('settings.feedback.theOpenaiApiKeyContainsInvalidCharacters'));
      return;
    }
    await this.bridge.setGptToken(trimmed);
    this.newToken = '';
    await this.reloadConfig()();
    this.feedback.emit(this.i18n.instant('settings.feedback.openaiApiKeySaved'));
  }

  async saveOpenRouterToken(): Promise<void> {
    const trimmed = this.newOpenRouterToken.trim();
    if (!trimmed) return;
    if (!/^[\x21-\x7E]+$/.test(trimmed)) {
      this.errorFeedback.emit(this.i18n.instant('settings.feedback.theOpenrouterApiKeyContainsInvalidCharacters'));
      return;
    }
    await this.bridge.setOpenRouterToken(trimmed);
    this.newOpenRouterToken = '';
    await this.reloadConfig()();
    this.feedback.emit(this.i18n.instant('settings.feedback.openrouterApiKeySaved'));
  }
}
