import { fakeAsync, flushMicrotasks, TestBed } from '@angular/core/testing';
import { ElectronBridgeService } from '../../core/services/electron-bridge.service';
import { WorkspaceStoreService } from '../../core/services/workspace-store.service';
import { PipelineDrawerComponent } from './pipeline-drawer.component';

describe('DUB-79 pipeline review', () => {
  const state = { projectId: 'episode', currentStage: 'combined' };
  let drawer: PipelineDrawerComponent;
  let save: jasmine.Spy;
  let resume: jasmine.Spy;

  beforeEach(() => {
    save = jasmine.createSpy('flushPipelineWorkspace').and.resolveTo();
    resume = jasmine.createSpy('resumeUnifiedPipeline').and.resolveTo(state);
    TestBed.configureTestingModule({
      providers: [
        { provide: WorkspaceStoreService, useValue: {
          activeProjectId: () => state.projectId, activeMedia: () => undefined,
          unifiedPipeline: () => state, flushPipelineWorkspace: save, acceptPipelineCheckpoint: () => {}
        } },
        { provide: ElectronBridgeService, useValue: {
          resumeUnifiedPipeline: resume, submitPipelineFeedback: async () => state
        } }
      ]
    }).overrideComponent(PipelineDrawerComponent, { set: { template: '', imports: [] } });
    drawer = TestBed.createComponent(PipelineDrawerComponent).componentInstance;
  });

  it('waits for pending edits before resuming', fakeAsync(() => {
    drawer.resume();
    expect(save).toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    flushMicrotasks();
    expect(resume).toHaveBeenCalledOnceWith(state.projectId);
  }));

  it('stops feedback and resume if saving fails', fakeAsync(() => {
    save.and.rejectWith(new Error('PIPELINE_WORKSPACE_SAVE_FAILED'));
    drawer.feedback.set('Review the voice');
    drawer.submitFeedback(true);
    flushMicrotasks();
    expect(resume).not.toHaveBeenCalled();
    expect(drawer.error()).toBe('PIPELINE_WORKSPACE_SAVE_FAILED');
    expect(drawer.busy()).toBeFalse();
  }));
});
