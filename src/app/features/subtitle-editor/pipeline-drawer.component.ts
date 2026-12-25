import { Component, ElementRef, computed, inject, signal, viewChild } from '@angular/core';
import { DecimalPipe, PercentPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import type {
  PipelineCheckpoint, PipelineMode, SeriesNoteDecision
} from '../../../../electron/services/dubbing.service';
import { ElectronBridgeService } from '../../core/services/electron-bridge.service';
import { WorkspaceStoreService } from '../../core/services/workspace-store.service';
import { formatSrtTimestamp } from '../../core/models/workspace.models';

@Component({
  selector: 'app-pipeline-drawer',
  imports: [DecimalPipe, FormsModule, PercentPipe, TranslatePipe],
  templateUrl: './pipeline-drawer.component.html',
  styleUrl: './pipeline-drawer.component.css'
})
export class PipelineDrawerComponent {
  readonly store = inject(WorkspaceStoreService);
  private readonly bridge = inject(ElectronBridgeService);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('drawer');
  private readonly dubAudio = viewChild<ElementRef<HTMLAudioElement>>('dubAudio');
  private clipEnd?: number;
  private readonly selectedMode = signal<PipelineMode>('stepped');

  readonly supported = this.bridge.supportsUnifiedPipeline;
  readonly checkpoint = this.store.unifiedPipeline;
  readonly mode = computed(() =>
    this.canStart() ? this.selectedMode() : this.checkpoint()?.mode ?? this.selectedMode()
  );
  readonly busy = signal(false);
  readonly feedback = signal('');
  readonly error = signal('');
  readonly stages = ['recon', 'combined', 'dub', 'judge'] as const;
  readonly formatTime = formatSrtTimestamp;
  readonly stageIndex = computed(() => {
    const stage = this.checkpoint()?.currentStage;
    return stage === 'completed' ? this.stages.length : stage ? this.stages.indexOf(stage) : -1;
  });
  readonly canStart = computed(() => !this.checkpoint() || this.checkpoint()?.status === 'completed');
  readonly hasLines = computed(() => this.store.activeProject().segments.some(
    ({ originalText, translatedText }) => Boolean(originalText.trim() || translatedText.trim())
  ));
  readonly canResume = computed(() => {
    const state = this.checkpoint();
    return !!state && ['paused', 'waiting_review', 'error'].includes(state.status);
  });
  readonly pendingNotes = computed(() =>
    this.checkpoint()?.feedbackHistory.filter((entry) => entry.seriesNoteDecision === 'pending') ?? []
  );
  readonly canApproveNotes = computed(() => Boolean(this.store.activeProject().seriesId));
  readonly dubUrl = computed(() => {
    const path = this.checkpoint()?.output?.dub?.dubTrackPath;
    return path ? this.bridge.getMediaUrl(path) : '';
  });
  readonly lineNumbers = computed(() => new Map(
    this.store.activeProject().segments.map(({ id }, index) => [id, index + 1])
  ));

  open(): void {
    this.selectedMode.set(this.checkpoint()?.mode ?? 'stepped');
    this.feedback.set('');
    this.dialog().nativeElement.showModal();
    const projectId = this.store.activeProjectId();
    void this.perform(() => this.bridge.getUnifiedPipelineState(projectId));
  }

  close(): void {
    this.dialog().nativeElement.close();
  }

  onClose(): void {
    this.dubAudio()?.nativeElement.pause();
    this.clipEnd = undefined;
  }

  playClip(start: number, end: number): void {
    const audio = this.dubAudio()?.nativeElement;
    if (!audio) return;
    this.clipEnd = end;
    audio.currentTime = start;
    void audio.play().catch(() => {});
  }

  stopAtClipEnd(audio: HTMLAudioElement): void {
    if (this.clipEnd !== undefined && audio.currentTime >= this.clipEnd) {
      audio.pause();
      this.clipEnd = undefined;
    }
  }

  selectMode(mode: PipelineMode): void {
    this.selectedMode.set(mode);
  }

  start(): void {
    const project = this.store.activeProject();
    const media = this.store.activeMedia();
    const mode = this.mode();
    const duration = this.store.duration();
    void this.perform(async () => {
      await this.store.flushPipelineWorkspace();
      return this.bridge.startUnifiedPipeline({
        projectId: project.id, projectName: project.name, seriesId: project.seriesId,
        episodeKey: project.episodeKey, sourceLang: project.sourceLang, targetLang: project.targetLang,
        mediaId: media?.id, sourceFilePath: media?.localFilePath, vocalPath: media?.vocalPath,
        existingDubTrackPath: media?.dubTrackPath, duration, mode,
        segments: project.segments.map(({
          id, start, end, originalText, translatedText, speaker, speakerReason, prosodyHint, audioEmotion
        }) => ({
          id, start, end, originalText, translatedText, speaker, speakerReason, prosodyHint, audioEmotion,
          text: originalText.trim() || translatedText.trim()
        }))
      });
    });
  }

  pause(): void {
    const projectId = this.store.activeProjectId();
    void this.perform(() => this.bridge.pauseUnifiedPipeline(projectId));
  }

  resume(): void {
    const projectId = this.store.activeProjectId();
    void this.perform(() => this.bridge.resumeUnifiedPipeline(projectId));
  }

  submitFeedback(resume: boolean): void {
    const state = this.checkpoint();
    const text = this.feedback().trim();
    if (!state || state.currentStage === 'completed' || !text) return;
    const { projectId, currentStage: stage } = state;
    void this.perform(async () => {
      const updated = await this.bridge.submitPipelineFeedback(projectId, { stage, text });
      this.store.acceptPipelineCheckpoint(updated);
      this.feedback.set('');
      return resume ? this.bridge.resumeUnifiedPipeline(projectId) : updated;
    });
  }

  resolveNote(feedbackId: string, decision: SeriesNoteDecision): void {
    const projectId = this.store.activeProjectId();
    void this.perform(async () => {
      if (decision === 'approve') await this.store.flushPipelineWorkspace();
      return this.bridge.resolveSeriesNoteFeedback(projectId, feedbackId, decision);
    });
  }

  lineLabel(ids: readonly string[]): string {
    const numbers = this.lineNumbers();
    return ids.map((id) => numbers.has(id) ? `#${numbers.get(id)}` : id).join(', ');
  }

  private async perform(operation: () => Promise<PipelineCheckpoint | null>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const state = await operation();
      if (state) this.store.acceptPipelineCheckpoint(state);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.error.set(message.match(/\bPIPELINE_[A-Z_]+\b/)?.[0] ?? 'PIPELINE_REQUEST_FAILED');
    } finally {
      this.busy.set(false);
    }
  }
}
