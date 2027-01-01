import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslateService, TranslateService } from '@ngx-translate/core';
import type { SeriesGoldenRefEntry, VoiceprintEntry } from '../../../../../electron/services/dubbing.service';
import en from '../../../core/i18n/en.json';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import { SeriesBrainStoreService } from '../../../core/services/series-brain-store.service';
import { SeriesBrainPageComponent } from './series-brain-page.component';

describe('Series Brain Voice Memory', () => {
  const series = { id: 'show', name: 'Show', documents: [], createdAt: 0, updatedAt: 0 };
  const child: SeriesGoldenRefEntry = {
    speakerKey: 'child ari', speakerName: 'Child Ari', path: 'child.wav', bucket: 'neutral', pinned: true
  };
  const adult: VoiceprintEntry = {
    name: 'Adult Ari', seriesId: series.id, scope: 'series', voice: 'onyx',
    gender: 'male', embedding: [], samples: 4, pitchHz: 132
  };
  let fixture: ComponentFixture<SeriesBrainPageComponent>;
  let store: SeriesBrainStoreService;
  let bridge: ElectronBridgeService;

  async function render(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [SeriesBrainPageComponent],
      providers: [provideRouter([]), provideTranslateService()]
    });
    bridge = TestBed.inject(ElectronBridgeService);
    store = TestBed.inject(SeriesBrainStoreService);
    spyOn(store, 'refreshList').and.resolveTo();
    store.activeSeries.set(series);
    fixture = TestBed.createComponent(SeriesBrainPageComponent);
    const translator = TestBed.inject(TranslateService);
    translator.setTranslation('en', en);
    translator.use('en');
    spyOnProperty(bridge, 'isElectron', 'get').and.returnValue(true);
  });

  it('loads the selected series on tab open and deletes each entry by its exact identity', async () => {
    const refs = spyOn(bridge, 'listSeriesGoldenRefs').and.resolveTo([child]);
    const prints = spyOn(bridge, 'listVoiceprints').and.resolveTo([adult]);
    const deleteRef = spyOn(bridge, 'deleteSeriesGoldenRef').and.callFake(async () => {
      refs.and.resolveTo([]);
      return true;
    });
    const deletePrint = spyOn(bridge, 'deleteVoiceprint').and.callFake(async () => {
      prints.and.resolveTo([]);
      return true;
    });
    await render();
    expect(refs).not.toHaveBeenCalled();
    expect(prints).not.toHaveBeenCalled();
    const host: HTMLElement = fixture.nativeElement;
    Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Voice Memory')!.click();
    await render();
    expect(refs).toHaveBeenCalledOnceWith(series.id);
    expect(prints).toHaveBeenCalledOnceWith({ seriesId: series.id });
    expect(host.textContent).toContain(child.speakerName);
    expect(host.textContent).toContain(adult.name);
    expect(host.textContent).toContain('132 Hz');
    expect(host.textContent).toContain('Samples · 4');

    host.querySelector<HTMLButtonElement>('button[aria-label="Delete golden reference for Child Ari"]')!.click();
    await render();
    expect(deleteRef).toHaveBeenCalledOnceWith(series.id, child.speakerKey);
    expect(host.textContent).toContain('No golden voice references saved for this series.');
    host.querySelector<HTMLButtonElement>('button[aria-label="Delete voiceprint for Adult Ari"]')!.click();
    await render();
    expect(deletePrint).toHaveBeenCalledOnceWith({ seriesId: series.id, scope: 'series', speakerName: adult.name });
    expect(host.textContent).toContain('No voiceprints saved for this series.');
  });

  it('loads the newly selected series while the Voice Memory tab stays open', async () => {
    const list = spyOn(bridge, 'listSeriesGoldenRefs').and.callFake(async (id) => id === series.id ? [child] : []);
    spyOn(bridge, 'listVoiceprints').and.resolveTo([]);
    store.activeTab.set('voiceMemory');
    await render();
    expect(fixture.componentInstance.goldenRefs()).toEqual([child]);
    store.activeSeries.set({ ...series, id: 'another-show' });
    await render();
    expect(list).toHaveBeenCalledWith('another-show');
    expect(fixture.componentInstance.goldenRefs()).toEqual([]);
  });
});
