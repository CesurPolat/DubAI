import { computed, signal } from '@angular/core';
import { ComponentFixture, fakeAsync, flushMicrotasks, TestBed, tick } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslateLoader, provideTranslateService, TranslateService } from '@ngx-translate/core';
import type { PipelineCheckpoint } from '../../../../../../electron/services/dubbing.service';
import { StaticTranslateLoader } from '../../../../core/i18n/static-translate-loader';
import type { PipelineJobState } from '../../../../core/models/workspace.models';
import { ElectronBridgeService } from '../../../../core/services/electron-bridge.service';
import { SeriesBrainStoreService } from '../../../../core/services/series-brain-store.service';
import { UsageStoreService } from '../../../../core/services/usage-store.service';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { UsagePillComponent } from '../../../../shared/components/usage-pill/usage-pill.component';
import { StudioTopbarComponent } from './studio-topbar.component';

describe('DUB-88 Studio topbar', () => {
  const projects = [
    { id: 'visible', name: 'Episode 1', sourceLang: 'ja', targetLang: 'tr', segments: [{ originalText: 'Line' }] },
    { id: 'running', name: 'Episode 2', sourceLang: 'ja', targetLang: 'tr', segments: [] }
  ];
  const checkpoint: PipelineCheckpoint = {
    projectId: 'running', runId: 'run', mode: 'stepped', currentStage: 'combined',
    status: 'running', pauseRequested: false, feedbackHistory: [], updatedAt: 1,
    stageProgress: { detail: 'Batch 4/10', percent: 40 }
  };
  const mcp = { running: true, host: 'localhost', port: 1842, url: 'http://localhost:1842/mcp', toolCount: 22 };
  let fixture: ComponentFixture<StudioTopbarComponent>;
  let host: HTMLElement;
  let activeProjectId: ReturnType<typeof signal<string>>;
  let pipeline: ReturnType<typeof signal<PipelineCheckpoint | null>>;
  let jobState: ReturnType<typeof signal<PipelineJobState>>;
  let runStudioAction: jasmine.Spy;
  let snapSegmentsToVocal: jasmine.Spy;
  let pauseUnifiedPipeline: jasmine.Spy;
  let getUnifiedPipelineState: jasmine.Spy;
  let estimateStudioActionCost: jasmine.Spy;
  let togglePauseActiveJob: jasmine.Spy;
  let cancelActiveJob: jasmine.Spy;

  function button(label: string): HTMLButtonElement {
    const result = Array.from(host.querySelectorAll('button')).find((element) =>
      element.getAttribute('aria-label') === label ||
      element.title === label ||
      element.textContent?.trim().startsWith(label)
    );
    if (!result) throw new Error('Missing button: ' + label);
    return result;
  }

  beforeEach(async () => {
    activeProjectId = signal('visible');
    pipeline = signal<PipelineCheckpoint | null>(null);
    jobState = signal({ running: false, label: '', progress: 0 });
    runStudioAction = jasmine.createSpy('runStudioAction').and.resolveTo();
    snapSegmentsToVocal = jasmine.createSpy('snapSegmentsToVocal').and.resolveTo();
    pauseUnifiedPipeline = jasmine.createSpy('pauseUnifiedPipeline').and.resolveTo(null);
    getUnifiedPipelineState = jasmine.createSpy('getUnifiedPipelineState').and.resolveTo(null);
    estimateStudioActionCost = jasmine.createSpy('estimateStudioActionCost').and.resolveTo(null);
    togglePauseActiveJob = jasmine.createSpy('togglePauseActiveJob');
    cancelActiveJob = jasmine.createSpy('cancelActiveJob');

    await TestBed.configureTestingModule({
      imports: [StudioTopbarComponent],
      providers: [
        provideRouter([]),
        provideTranslateService({ loader: provideTranslateLoader(StaticTranslateLoader), fallbackLang: 'en' }),
        { provide: WorkspaceStoreService, useValue: {
          projects: () => projects,
          activeProjectId,
          activeProject: computed(() => projects.find((project) => project.id === activeProjectId())!),
          activeMedia: () => ({ vocalPath: 'vocal.wav', instrumentalUrl: 'instrumental.wav' }),
          selectProject: (id: string) => activeProjectId.set(id),
          jobState,
          unifiedPipeline: computed(() => pipeline()?.projectId === activeProjectId() ? pipeline() : null),
          runningUnifiedPipeline: computed(() => pipeline()?.status === 'running' ? pipeline() : null),
          runStudioAction, snapSegmentsToVocal, togglePauseActiveJob, cancelActiveJob
        } },
        { provide: SeriesBrainStoreService, useValue: { seriesList: () => [], refreshList: () => {} } },
        { provide: UsageStoreService, useValue: { setProjectContext: () => {} } },
        { provide: ElectronBridgeService, useValue: {
          supportsUnifiedPipeline: true, mcpGetStatus: async () => mcp, onMcpStatus: () => () => {},
          pauseUnifiedPipeline, getUnifiedPipelineState, estimateStudioActionCost, getMediaUrl: () => ''
        } }
      ]
    }).overrideComponent(UsagePillComponent, { set: { template: '', imports: [] } }).compileComponents();

    fixture = TestBed.createComponent(StudioTopbarComponent);
    TestBed.inject(TranslateService).use('en').subscribe();
    host = fixture.nativeElement;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('shows only the active Pipeline step and status without a long stepper or legacy buttons', () => {
    const idle = button('Unified Pipeline v2 · Ready');
    expect(idle.textContent?.trim()).toBe('Start Dubbing');
    expect(idle.textContent).not.toContain('UVR');

    pipeline.set({ ...checkpoint, projectId: 'visible', status: 'waiting_review' });
    fixture.detectChanges();

    const active = button('Unified Pipeline v2 · Ready for review');
    expect(active.querySelector('[aria-current="step"]')?.textContent).toContain('Analysis + Translation');
    expect(active.textContent?.trim()).toMatch(/Review$/);
    for (const hidden of ['UVR', 'Recon', 'Dubbing']) {
      expect(active.textContent).not.toContain(hidden);
    }
    expect(host.querySelector('.pipeline-trigger')).toBeNull();
    expect(Array.from(host.querySelectorAll('button')).some((element) =>
      element.title.startsWith('Step 2:') || element.title.startsWith('Step 3:') ||
      ['Voices', 'Translate'].includes(element.textContent?.trim() ?? '')
    )).toBeFalse();

    active.click();
    fixture.detectChanges();
    expect(host.querySelector('.pipeline-drawer')).not.toBeNull();
    active.click();
    fixture.detectChanges();
    expect(host.querySelector('.pipeline-drawer')).toBeNull();

    pipeline.set({ ...checkpoint, projectId: 'visible', currentStage: 'completed', status: 'completed' });
    fixture.detectChanges();
    const done = button('Unified Pipeline v2 · Completed');
    expect(done.textContent?.trim()).toBe('Completed');
    expect(done.textContent).not.toContain('UVR');
  });

  it('shows inline judging in the fourth stage during Dub review', () => {
    pipeline.set({
      ...checkpoint, projectId: 'visible', currentStage: 'dub', status: 'waiting_review',
      output: { revision: 2, lines: [], dub: {
        dubTrackPath: 'dub.mp3', synthesizedIds: [], inlineJudgeSummary: {
          screenedCount: 7, fastAcceptedCount: 4, repairedCount: 2,
          overlapIslandsChecked: 3, overlapIslandsAdjusted: 1, skippedUnsupportedAudio: true
        }
      } }
    });
    fixture.detectChanges();

    const review = button('Unified Pipeline v2 · Ready for review');
    expect(review.querySelector('[aria-current="step"]')?.textContent).toContain('Dubbing');
    review.click();
    fixture.detectChanges();
    const drawer = host.querySelector('.pipeline-drawer')!;
    expect(Array.from(drawer.querySelectorAll('.stage-list li'), (stage) => stage.textContent?.trim()))
      .toEqual(['UVR', 'Recon', 'Analysis + Translation', 'Dubbing']);
    expect(drawer.querySelector('[role="tab"].active')?.textContent?.trim()).toBe('Dub');
    expect(drawer.textContent).toContain('Inline Audio Judge');
    expect(drawer.textContent).toContain('7 clips screened · 4 fast accepted · 2 repaired');
    expect(drawer.textContent).toContain('3 overlap groups checked · 1 adjusted');
    expect(drawer.textContent).toContain('Inline judging was skipped.');
    expect(drawer.textContent).not.toContain('Feedback repair report');
  });

  it('shows live progress for the running episode and targets it when opening or pausing', fakeAsync(() => {
    pipeline.set(checkpoint);
    jobState.set({ projectId: 'running', running: true, label: 'Batch 4/10', progress: 40 });
    fixture.detectChanges();

    const live = button('Episode 2 · Analysis + Translation · Batch 4/10');
    expect(live.textContent).toContain('Episode 2');
    expect(live.textContent).toContain('Batch 4/10');
    expect(live.textContent).toContain('40%');

    button('Pause').click();
    flushMicrotasks();
    expect(pauseUnifiedPipeline).toHaveBeenCalledOnceWith('running');
    expect(activeProjectId()).toBe('visible');

    live.click();
    fixture.detectChanges();
    expect(activeProjectId()).toBe('running');
    expect(getUnifiedPipelineState).toHaveBeenCalledOnceWith('running');
    expect(host.querySelector('.pipeline-drawer')).not.toBeNull();
  }));

  it('shows the single job episode, preserves its controls, and disables Toolbox actions', () => {
    jobState.set({ projectId: 'running', running: true, label: 'Separating vocals', progress: 25 });
    fixture.detectChanges();

    expect(host.textContent).toContain('Episode 2');
    expect(host.textContent).toContain('Separating vocals');
    expect(host.textContent).toContain('25%');
    button('Pause').click();
    button('Cancel').click();
    expect(togglePauseActiveJob).toHaveBeenCalledTimes(1);
    expect(cancelActiveJob).toHaveBeenCalledTimes(1);

    button('Toolbox').click();
    fixture.detectChanges();
    expect(button('Separate / Refresh UVR Vocals').disabled).toBeTrue();
    expect(button('Align Vocal SRT').disabled).toBeTrue();
    expect(button('Generate Dub Only').disabled).toBeTrue();
  });

  it('opens single-step tools and MCP status, copies the endpoint, and confirms dub only', fakeAsync(() => {
    const copy = spyOn(navigator.clipboard, 'writeText').and.resolveTo();
    const openToolbox = () => {
      button('Toolbox').click();
      fixture.detectChanges();
    };

    openToolbox();
    expect(host.textContent).toContain('MCP Active · 22 tools');
    expect(host.textContent).toContain(mcp.url);
    expect(button('Separate / Refresh UVR Vocals').textContent).toContain('Ready');
    button('Copy').click();
    flushMicrotasks();
    fixture.detectChanges();
    expect(copy).toHaveBeenCalledOnceWith(mcp.url);
    expect(button('Copied ✓')).toBeTruthy();
    tick(1800);

    document.body.click();
    fixture.detectChanges();
    expect(host.querySelector('[aria-label="Single-Step Tools"]')).toBeNull();

    openToolbox();
    button('Separate / Refresh UVR Vocals').click();
    fixture.detectChanges();
    expect(runStudioAction).toHaveBeenCalledOnceWith('uvr');

    openToolbox();
    button('Align Vocal SRT').click();
    flushMicrotasks();
    fixture.detectChanges();
    expect(snapSegmentsToVocal).toHaveBeenCalledTimes(1);

    openToolbox();
    button('Generate Dub Only').click();
    flushMicrotasks();
    fixture.detectChanges();
    expect(estimateStudioActionCost).toHaveBeenCalledOnceWith(jasmine.objectContaining({ mode: 'dub', projectId: 'visible' }));
    expect(runStudioAction).toHaveBeenCalledTimes(1);
    const confirmStart = Array.from(host.querySelectorAll('button'))
      .filter((element) => element.textContent?.trim() === 'Start')
      .at(-1);
    expect(confirmStart).toBeTruthy();
    confirmStart!.click();
    expect(runStudioAction).toHaveBeenCalledWith('dub');
  }));
});
