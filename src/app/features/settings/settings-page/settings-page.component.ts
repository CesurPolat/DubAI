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
import type { AppConfigSummary } from '../../../core/models/workspace.models';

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
  readonly feedback = signal<string>('');

  newToken = '';

  async ngOnInit(): Promise<void> {
    await this.loadConfig();
  }

  async loadConfig(): Promise<void> {
    this.isLoading.set(true);
    try {
      const cfg = await this.bridge.getConfig();
      this.config.set(cfg);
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

  async saveToken(): Promise<void> {
    const trimmed = this.newToken.trim();
    if (!trimmed) return;
    await this.bridge.setGptToken(trimmed);
    this.newToken = '';
    await this.loadConfig();
    this.showFeedback('OpenAI API anahtarı kaydedildi.');
  }

  private showFeedback(msg: string): void {
    this.feedback.set(msg);
    setTimeout(() => {
      if (this.feedback() === msg) {
        this.feedback.set('');
      }
    }, 3000);
  }
}
