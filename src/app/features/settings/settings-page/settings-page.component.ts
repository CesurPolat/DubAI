import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matArrowBack,
  matCheckCircle,
  matError,
  matFolderOpen,
  matRefresh,
  matVisibility,
  matVisibilityOff
} from '@ng-icons/material-icons/baseline';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import {
  AiProvider,
  AppConfigSummary,
  OPENROUTER_MODELS
} from '../../../core/models/workspace.models';

@Component({
  selector: 'app-settings-page',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, NgIcon],
  providers: [
    provideIcons({
      matArrowBack,
      matCheckCircle,
      matError,
      matFolderOpen,
      matRefresh,
      matVisibility,
      matVisibilityOff
    })
  ],
  templateUrl: './settings-page.component.html',
  styleUrl: './settings-page.component.css'
})
export class SettingsPageComponent implements OnInit {
  private bridge = inject(ElectronBridgeService);

  readonly config = signal<AppConfigSummary | null>(null);
  readonly isLoading = signal<boolean>(true);
  readonly showTokenInput = signal<boolean>(false);
  readonly showOpenRouterTokenInput = signal<boolean>(false);
  readonly feedback = signal<string>('');
  readonly errorFeedback = signal<string>('');
  readonly openRouterModels = OPENROUTER_MODELS;

  newToken = '';
  newOpenRouterToken = '';
  openRouterModelInput = 'openai/gpt-4o-mini';

  async ngOnInit(): Promise<void> {
    await this.loadConfig();
  }

  async loadConfig(): Promise<void> {
    this.isLoading.set(true);
    try {
      const cfg = await this.bridge.getConfig();
      this.config.set(cfg);
      this.openRouterModelInput = cfg.openRouterModel || 'openai/gpt-4o-mini';
    } finally {
      this.isLoading.set(false);
    }
  }

  async changeDirectory(): Promise<void> {
    const dir = await this.bridge.selectDirectory();
    if (dir && dir !== '-1') {
      await this.loadConfig();
      this.showFeedback('Çalışma klasörü güncellendi.');
    }
  }

  async selectProvider(provider: AiProvider): Promise<void> {
    await this.bridge.setAiProvider(provider);
    await this.loadConfig();
    this.showFeedback(
      provider === 'openrouter'
        ? 'Çeviri sağlayıcısı OpenRouter olarak ayarlandı.'
        : 'Çeviri sağlayıcısı OpenAI olarak ayarlandı.'
    );
  }

  async saveToken(): Promise<void> {
    const trimmed = this.newToken.trim();
    if (!trimmed) return;
    if (!/^[\x21-\x7E]+$/.test(trimmed)) {
      this.showError('OpenAI API anahtarı geçersiz karakter içeriyor. Lütfen yalnızca ASCII "sk-..." anahtarını yapıştırın.');
      return;
    }
    await this.bridge.setGptToken(trimmed);
    this.newToken = '';
    await this.loadConfig();
    this.showFeedback('OpenAI API anahtarı kaydedildi.');
  }

  async saveOpenRouterToken(): Promise<void> {
    const trimmed = this.newOpenRouterToken.trim();
    if (!trimmed) return;
    if (!/^[\x21-\x7E]+$/.test(trimmed)) {
      this.showError('OpenRouter API anahtarı geçersiz karakter içeriyor. Lütfen geçerli "sk-or-v1-..." anahtarını yapıştırın.');
      return;
    }
    await this.bridge.setOpenRouterToken(trimmed);
    this.newOpenRouterToken = '';
    await this.loadConfig();
    this.showFeedback('OpenRouter API anahtarı kaydedildi.');
  }

  async saveOpenRouterModel(model?: string): Promise<void> {
    const target = (model ?? this.openRouterModelInput).trim();
    if (!target) return;
    this.openRouterModelInput = target;
    await this.bridge.setOpenRouterModel(target);
    await this.loadConfig();
    this.showFeedback(`OpenRouter modeli güncellendi: ${target}`);
  }

  private showFeedback(msg: string): void {
    this.errorFeedback.set('');
    this.feedback.set(msg);
    setTimeout(() => {
      if (this.feedback() === msg) {
        this.feedback.set('');
      }
    }, 3500);
  }

  private showError(msg: string): void {
    this.feedback.set('');
    this.errorFeedback.set(msg);
    setTimeout(() => {
      if (this.errorFeedback() === msg) {
        this.errorFeedback.set('');
      }
    }, 5000);
  }
}
