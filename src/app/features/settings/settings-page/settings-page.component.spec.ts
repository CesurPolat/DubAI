import { NgZone } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslateService } from '@ngx-translate/core';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import { SETTINGS_SEARCH_ENTRIES } from '../settings-search.utils';
import { SettingsPageComponent } from './settings-page.component';

describe('SettingsPageComponent search', () => {
  it('DUB-65 opens the AI controls from speaker settings and keeps their values independent of analysis mode', async () => {
    TestBed.configureTestingModule({
      imports: [SettingsPageComponent],
      providers: [provideRouter([]), provideTranslateService()]
    });
    const bridge = TestBed.inject(ElectronBridgeService);
    const fixture = TestBed.createComponent(SettingsPageComponent);
    const page = fixture.componentInstance;
    spyOn(page as unknown as { showFeedback(message: string): void }, 'showFeedback');
    const host: HTMLElement = fixture.nativeElement;
    fixture.detectChanges();
    await fixture.whenStable();
    page.jumpToSetting(SETTINGS_SEARCH_ENTRIES.find(item => item.id === 'emotion-analysis-mode')!);
    fixture.detectChanges();
    await fixture.whenStable();
    const mode = host.querySelector('[data-setting-id="emotion-analysis-mode"]')!;
    expect(mode.querySelectorAll('button').length).toBe(3);
    expect(host.querySelector('[data-setting-id="emotion-engine"]')).toBeNull();
    mode.nextElementSibling!.querySelector('button')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(page.activeSection()).toBe('ai');
    const engine = host.querySelector('[data-setting-id="emotion-engine"]')!;
    expect(document.activeElement).toBe(engine);
    const model = host.querySelector<HTMLInputElement>('#emotion-model')!;
    const base = { name: 'Model', provider: 'test', contextLength: 0, promptPricePerM: null, isFree: false };
    page.liveLlmModels.set([{ ...base, id: 'test/text' }, { ...base, id: 'test/audio', supportsAudioInput: true }]);
    fixture.detectChanges();
    const ids = Array.from(model.list!.options, option => option.value);
    expect(ids).toContain('test/audio');
    expect(ids).not.toContain('test/text');
    model.value = '  test/audio  ';
    model.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    engine.querySelectorAll('button')[1].click();
    await fixture.whenStable();
    const saved = await bridge.getStudioSettings();
    expect(saved.diarization.emotionAnalysisMode).toBe('off');
    expect(saved.diarization.emotionEngine).toBe('local-ser');
    expect(saved.diarization.openrouterEmotionModel).toBe('test/audio');
    expect((await bridge.resetStudioSettings('speaker')).diarization).toEqual(saved.diarization);
  });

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
      zone.run(() => settings.jumpToSetting(target));
      fixture.detectChanges();
      await fixture.whenStable();
      const anchor = host.querySelector(`[data-setting-id="${target.id}"]`);
      expect(anchor).withContext(target.id).not.toBeNull();
      expect(document.activeElement).withContext(target.id).toBe(anchor);
      if (target.id === 'emotion-engine' || target.id === 'emotion-openrouter-model') {
        expect(settings.activeSection()).toBe('ai');
        expect(settings.studioSettings()?.diarization.emotionAnalysisMode).toBe('off');
      }
      if (target.id === 'ai-provider') {
        expect(host.querySelector('[data-setting-id="openrouter-key"]')).toBeNull();
      }
    }
  });
});
