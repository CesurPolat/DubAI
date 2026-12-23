import { DOCUMENT, inject, Injectable, signal } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import type { UiLanguage } from '../../../../electron/services/config.service';
import { ElectronBridgeService } from './electron-bridge.service';

const STORAGE_KEY = 'dubai.uiLanguage';

@Injectable({ providedIn: 'root' })
export class I18nService {
  readonly lang = signal<UiLanguage>('tr');

  private readonly translate = inject(TranslateService);
  private readonly bridge = inject(ElectronBridgeService);
  private readonly document = inject(DOCUMENT);
  private selectionVersion = 0;

  constructor() {
    let cached: string | null = null;
    try {
      cached = localStorage.getItem(STORAGE_KEY);
    } catch {
      // The renderer can still use Electron configuration when storage is unavailable.
    }
    this.applyLanguage(cached === 'en' ? 'en' : 'tr');

    if (this.bridge.isElectron) {
      void this.bridge.getConfig().then(({ uiLanguage }) => {
        if (this.selectionVersion === 0 && (uiLanguage === 'tr' || uiLanguage === 'en')) {
          this.applyLanguage(uiLanguage);
        }
      }).catch(console.error);
    }
  }

  async setLanguage(lang: UiLanguage): Promise<void> {
    this.selectionVersion++;
    this.applyLanguage(lang);
    try {
      await this.bridge.setUiLanguage(lang);
    } catch (error) {
      console.error('Could not persist the interface language in Electron', error);
    }
  }

  instant(key: string, params?: Record<string, unknown>): string {
    return this.translate.instant(key, params);
  }

  private applyLanguage(lang: UiLanguage): void {
    this.translate.use(lang).subscribe();
    this.lang.set(lang);
    this.document.documentElement.lang = lang;
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      // Storage is a startup cache. The language still applies to this renderer.
    }
  }
}
