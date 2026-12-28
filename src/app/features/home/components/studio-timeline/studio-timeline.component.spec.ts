import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslateService } from '@ngx-translate/core';
import { ElectronBridgeService } from '../../../../core/services/electron-bridge.service';
import { I18nService } from '../../../../core/services/i18n.service';
import { resolveStemLanes, type StemControls, type StemSources } from '../../../../core/services/stem-mixer';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { StudioTimelineComponent } from './studio-timeline.component';

describe('DUB-78 timeline', () => {
  it('shares loaded peaks, keeps missing stems disabled and does not decode again on solo', async () => {
    const controls = signal<StemControls>({ muted: [] });
    const sources: StemSources = {
      vocal: { path: 'dialogue.wav', url: 'file:dialogue' },
      backing: { path: 'backing.wav', url: 'file:backing' },
      background: { path: 'clean.wav', url: 'file:clean' }
    };
    const store = {
      activeMedia: () => ({ id: 'a', vocalPath: 'dialogue.wav', vocalUrl: 'file:dialogue' }),
      activeProject: () => ({ segments: [] }),
      duration: () => 12, timelineZoom: () => 1, currentTime: () => 0,
      isPlaying: () => false, audioMixMode: () => 'vocal', tracks: () => [],
      statusMessage: () => '', isTrackEffectivelyMuted: () => false,
      stemMixerOpen: signal(false), stemLoading: signal(false),
      stemLanes: computed(() => resolveStemLanes(sources, controls())),
      toggleStemSolo: () => controls.set({ solo: 'backing', muted: [] })
    };
    const extractWaveform = jasmine.createSpy('extractWaveform').and.callFake(
      async (path: string) => [path === 'backing.wav' ? 0.8 : 0.2]
    );
    TestBed.configureTestingModule({
      imports: [StudioTimelineComponent],
      providers: [
        provideTranslateService(),
        { provide: WorkspaceStoreService, useValue: store },
        { provide: ElectronBridgeService, useValue: { isElectron: true, extractWaveform } },
        { provide: I18nService, useValue: { instant: (key: string) => key } }
      ]
    });
    const fixture = TestBed.createComponent(StudioTimelineComponent);
    const element: HTMLElement = fixture.nativeElement;
    fixture.detectChanges();
    expect(element.querySelector('.stem-panel')).toBeNull();
    expect(extractWaveform).toHaveBeenCalledTimes(1);
    element.querySelector<HTMLButtonElement>('.mixer-toggle')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const solos = element.querySelectorAll<HTMLButtonElement>('.stem-row .solo');
    expect(solos.length).toBe(4);
    expect(solos[3].disabled).toBeTrue();
    expect(fixture.componentInstance.mixerRows().map(row => row.peaks)).toEqual([[0.2], [0.8], [0.2], []]);
    solos[1].click();
    fixture.detectChanges();
    expect(solos[1].getAttribute('aria-pressed')).toBe('true');
    expect(extractWaveform).toHaveBeenCalledTimes(3);
    element.querySelector<HTMLButtonElement>('.mixer-toggle')!.click();
    fixture.detectChanges();
    expect(element.querySelector('.stem-panel')).toBeNull();
  });
});
