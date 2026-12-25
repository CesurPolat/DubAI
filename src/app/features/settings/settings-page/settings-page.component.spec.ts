import { NgZone } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslateService } from '@ngx-translate/core';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import { SETTINGS_SEARCH_ENTRIES } from '../settings-search.utils';
import { SettingsPageComponent } from './settings-page.component';

describe('SettingsPageComponent search', () => {
  it('focuses every indexed setting across sections and Studio tabs', async () => {
    await TestBed.configureTestingModule({
      imports: [SettingsPageComponent],
      providers: [provideRouter([]), provideTranslateService()]
    }).compileComponents();
    const bridge = TestBed.inject(ElectronBridgeService);
    const config = await bridge.getConfig();
    spyOn(bridge, 'getConfig').and.resolveTo({ ...config, hasOpenRouterToken: true });
    const fixture = TestBed.createComponent(SettingsPageComponent);
    const settings = fixture.componentInstance;
    // Search focus does not depend on when the settings-saved toast disappears.
    spyOn(settings as unknown as { showFeedback(message: string): void }, 'showFeedback').and.stub();
    const zone = TestBed.inject(NgZone);
    const host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
    expect(host.querySelector('[aria-keyshortcuts="Control+K"]')).toBe(document.activeElement);

    for (const target of SETTINGS_SEARCH_ENTRIES) {
      if (target.id === 'openrouter-stt') {
        zone.run(() => settings.jumpToSetting(target));
        fixture.detectChanges();
        await fixture.whenStable();
        expect(document.activeElement).toBe(host.querySelector('[data-setting-id="stt-settings"]'));

        const sttEngineCards = host.querySelectorAll<HTMLButtonElement>('[data-setting-id="stt-engine"] button');
        sttEngineCards[1].click();
        await fixture.whenStable();
      }
      if (target.id === 'emotion-engine') {
        zone.run(() => settings.jumpToSetting(target));
        fixture.detectChanges();
        await fixture.whenStable();
        const analysisMode = host.querySelector('[data-setting-id="emotion-analysis-mode"]');
        expect(document.activeElement).toBe(analysisMode);

        const smartMode = analysisMode?.querySelectorAll<HTMLButtonElement>('button')[1];
        expect(smartMode).toBeDefined();
        smartMode?.click();
        await fixture.whenStable();
      }
      zone.run(() => settings.jumpToSetting(target));
      fixture.detectChanges();
      await fixture.whenStable();
      const anchor = host.querySelector(`[data-setting-id="${target.id}"]`);
      expect(anchor).withContext(target.id).not.toBeNull();
      expect(document.activeElement).withContext(target.id).toBe(anchor);
      if (target.id === 'ai-provider') {
        expect(host.querySelector('[data-setting-id="openrouter-key"]')).toBeNull();
      }
    }
  });
});
