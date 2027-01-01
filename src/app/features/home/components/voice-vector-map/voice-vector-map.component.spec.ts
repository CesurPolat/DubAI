import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslateService, TranslateService } from '@ngx-translate/core';
import en from '../../../../core/i18n/en.json';
import type { SubtitleSegment, VoiceVectorMapResult } from '../../../../core/models/workspace.models';
import { ElectronBridgeService } from '../../../../core/services/electron-bridge.service';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { VoiceVectorMapComponent } from './voice-vector-map.component';

describe('VoiceVectorMapComponent character controls', () => {
  const segments: SubtitleSegment[] = [
    { id: 'a', speaker: 'Child Ari', voice: 'nova', start: 1, end: 3 },
    { id: 'b', speaker: 'Child Ari', voice: 'nova', start: 4, end: 6 },
    { id: 'c', speaker: 'Adult Ari', voice: 'onyx', start: 7, end: 9 },
    { id: 'd', speaker: 'Mina', voice: 'alloy', start: 10, end: 12 }
  ].map((segment) => ({ ...segment, originalText: '', translatedText: '', status: 'draft' }));
  const originalClusters = ['SPK_1', 'SPK_1', 'SPK_2', 'SPK_1'];
  const vectorMap: VoiceVectorMapResult = {
    points: segments.map((segment, index) => ({
      segmentId: segment.id, clusterId: originalClusters[index],
      x: index / 4, y: 0, pitchHz: 110, genderHint: 'uncertain', centroidSim: 0.8, nearest: [], matchedSpeaker: null
    })),
    clusters: ['SPK_1', 'SPK_2'].map((clusterId, index) => ({
      clusterId, count: index === 0 ? 3 : 1, x: 0, y: 0, medianPitchHz: 110, genderHint: 'uncertain',
      similarities: {}, matchedSpeaker: null, matchedVoice: null, matchScore: null
    })),
    totalSegments: segments.length, embeddedSegments: segments.length, cached: false
  };
  const clip = { path: 'candidate.wav', bucket: 'neutral' as const, durationSec: 3, meanDb: -18,
    maxDb: -12, qualityScore: 10, sampleText: 'A line' };
  const golden = { speakerKey: 'child ari', speakerName: 'Child Ari', path: 'golden.wav',
    bucket: clip.bucket, pinned: true };
  let fixture: ComponentFixture<VoiceVectorMapComponent>;
  let store: WorkspaceStoreService;
  let bridge: ElectronBridgeService;

  async function render(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  function button(label: string): HTMLButtonElement {
    const buttons = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button'));
    const match = buttons.find((control) => control.textContent?.trim() === label || control.title === label);
    expect(match).withContext(label).toBeDefined();
    return match!;
  }

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [VoiceVectorMapComponent],
      providers: [provideRouter([]), provideTranslateService()]
    });
    bridge = TestBed.inject(ElectronBridgeService);
    spyOn(bridge, 'loadWorkspaceState').and.resolveTo(null);
    spyOn(bridge, 'saveWorkspaceState').and.resolveTo(true);
    store = TestBed.inject(WorkspaceStoreService);
    const translator = TestBed.inject(TranslateService);
    translator.setTranslation('en', en);
    translator.use('en');

    const { id } = store.activeProject();
    store.projects.set([{ ...store.activeProject(), segments, seriesId: 'series' }]);
    store.voiceVectorMapByProject.set({ [id]: vectorMap });
    store.selectedSegmentId.set('a');
    const settings = await bridge.getStudioSettings();
    spyOnProperty(bridge, 'isElectron', 'get').and.returnValue(true);
    spyOn(bridge, 'listVoiceprints').and.resolveTo([
      { name: 'Child Ari', voice: 'nova', gender: 'female', scope: 'series', samples: 4, embedding: [] }
    ]);
    spyOn(bridge, 'listSeriesGoldenRefs').and.resolveTo([]);
    spyOn(bridge, 'getStudioSettings').and.resolveTo(settings);
    fixture = TestBed.createComponent(VoiceVectorMapComponent);
    await render();
  });

  it('merges a selected speaker without moving other speakers sharing the acoustic cluster, then undoes', async () => {
    fixture.componentInstance.selectGroup('Child Ari');
    fixture.componentInstance.mergeTargetKey.set('Adult Ari');
    await render();
    button('Merge').click();
    expect(store.activeProject().segments.map(({ speaker }) => speaker)).toEqual(['Adult Ari', 'Adult Ari', 'Adult Ari', 'Mina']);
    expect(store.activeVoiceVectorMap()?.points.map(({ clusterId }) => clusterId)).toEqual(['SPK_2', 'SPK_2', 'SPK_2', 'SPK_1']);
    fixture.componentInstance.undoLastEdit();
    expect(store.activeProject().segments).toEqual(segments);
    expect(store.activeVoiceVectorMap()).toEqual(vectorMap);
  });

  it('splits only the selected line into a new speaker and cluster and undoes both edits', async () => {
    button('Split into New Speaker').click();
    const map = store.activeVoiceVectorMap()!;
    const point = map.points[0];
    expect(store.activeProject().segments[0].speaker).toBe('Child Ari 2');
    expect(store.activeProject().segments.slice(1)).toEqual(segments.slice(1));
    expect(point.clusterId).not.toBe('SPK_1');
    expect(map.clusters.find(({ clusterId }) => clusterId === point.clusterId)?.count).toBe(1);
    expect(map.clusters.find(({ clusterId }) => clusterId === 'SPK_1')?.count).toBe(2);
    fixture.componentInstance.undoLastEdit();
    expect(store.activeProject().segments).toEqual(segments);
    expect(store.activeVoiceVectorMap()).toEqual(vectorMap);
  });

  it('merges acoustic clusters in cluster mode and restores their original memberships on undo', async () => {
    const component = fixture.componentInstance;
    component.changeColorMode('cluster');
    component.selectGroup('SPK_1');
    await render();
    button('Merge').click();
    expect(store.activeVoiceVectorMap()?.clusters.map(({ clusterId, count }) => [clusterId, count])).toEqual([['SPK_2', 4]]);
    component.undoLastEdit();
    expect(store.activeVoiceVectorMap()).toEqual(vectorMap);
  });

  it('loads clips on expansion and pins a project reference under the correct series variant', async () => {
    const preview = spyOn(bridge, 'previewSpeakerReferenceBank').and.resolveTo([{
      displayName: 'Child Ari', speakerKey: 'child ari', primaryPath: clip.path,
      overridden: false, candidates: [clip]
    }]);
    const pin = spyOn(bridge, 'promoteSeriesGoldenRef').and.resolveTo(golden);
    const override = spyOn(bridge, 'setSpeakerRefOverride').and.resolveTo();
    fixture.componentInstance.selectGroup('Child Ari');
    await render();
    expect(preview).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('Voiceprint Saved');

    fixture.componentInstance.toggleReferences();
    await render();
    expect(preview).toHaveBeenCalledOnceWith(jasmine.objectContaining({ seriesId: 'series', speakerKeys: ['child ari'] }));
    button('Use in Project').click();
    await render();
    expect(override).toHaveBeenCalledOnceWith(store.activeProjectId(), 'child ari', clip.path);
    button('Pin to Series').click();
    await render();
    expect(pin).toHaveBeenCalledOnceWith({
      seriesId: 'series', projectId: store.activeProjectId(), speakerName: 'Child Ari',
      sourcePath: clip.path, bucket: clip.bucket, sampleText: clip.sampleText, pinned: true
    });
    expect(fixture.nativeElement.textContent).toContain('Pinned to Series');
  });
});
