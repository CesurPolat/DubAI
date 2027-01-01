import { Component, ElementRef, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { DecimalPipe, PercentPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import type {
  PipelineCheckpoint, PipelineMode, SeriesNoteDecision, SpeakerReferenceBankSnapshot
} from '../../../../electron/services/dubbing.service';
import { ElectronBridgeService } from '../../core/services/electron-bridge.service';
import { WorkspaceStoreService } from '../../core/services/workspace-store.service';
import { formatSrtTimestamp } from '../../core/models/workspace.models';

type DrawerTab = 'recon' | 'combined' | 'dub' | 'log';
type LineFilter = 'all' | 'changed' | 'original' | 'tight';

@Component({
  selector: 'app-pipeline-drawer',
  imports: [DecimalPipe, FormsModule, PercentPipe, TranslatePipe],
  templateUrl: './pipeline-drawer.component.html',
  styleUrl: './pipeline-drawer.component.css'
})
export class PipelineDrawerComponent {
  readonly store = inject(WorkspaceStoreService);
  private readonly bridge = inject(ElectronBridgeService);
  private readonly dubAudio = viewChild<ElementRef<HTMLAudioElement>>('dubAudio');
  private readonly referenceAudio = viewChild<ElementRef<HTMLAudioElement>>('referenceAudio');
  private readonly referenceScope = computed(() => JSON.stringify([
    this.store.activeProjectId(), this.store.activeMedia()?.id
  ]));
  private readonly loadedReferences = signal<{ scope: string; bank: SpeakerReferenceBankSnapshot[] } | null>(null);
  private readonly referenceFailure = signal<{ scope: string; key: string } | null>(null);
  private clipEnd?: number;
  private readonly selectedMode = signal<PipelineMode>('stepped');
  private lastAutoStage = '';

  readonly showTrigger = input(true);
  readonly supported = this.bridge.supportsUnifiedPipeline;
  readonly isOpen = signal(false);
  readonly activeTab = signal<DrawerTab>('recon');
  readonly lineFilter = signal<LineFilter>('all');
  readonly selectedSpeaker = signal<string>('all');
  readonly lineSearch = signal('');
  readonly checkpoint = this.store.unifiedPipeline;
  readonly mode = computed(() =>
    this.canStart() ? this.selectedMode() : this.checkpoint()?.mode ?? this.selectedMode()
  );
  readonly busy = signal(false);
  readonly feedback = signal('');
  readonly error = signal('');
  readonly referenceBusy = signal(false);
  readonly playingReferencePath = signal('');
  readonly speakerReferences = computed(() => {
    const result = this.loadedReferences();
    return result?.scope === this.referenceScope() ? result.bank : null;
  });
  readonly referenceError = computed(() => {
    const failure = this.referenceFailure();
    return failure?.scope === this.referenceScope() ? failure.key : '';
  });
  readonly stages = ['uvr', 'recon', 'combined', 'dub'] as const;
  readonly formatTime = formatSrtTimestamp;

  readonly stageIndex = computed(() => {
    const state = this.checkpoint();
    if (!state) return -1;
    if (state.uvrStatus === 'running') return 0;
    const stage = state.currentStage;
    if (stage === 'completed') return this.stages.length;
    return this.stages.indexOf(stage);
  });

  readonly liveProgress = computed(() => {
    const state = this.checkpoint();
    const job = this.store.jobState();
    const sp = state?.stageProgress;
    if (state?.status === 'running') {
      const percent = job.running && job.progress > 0 ? job.progress : (sp?.percent ?? 0);
      const detail = (job.running && job.label) ? job.label : (sp?.detail ?? '');
      return { percent: Math.max(0, Math.min(100, Math.round(percent))), detail, active: true };
    }
    if (sp) {
      return { percent: Math.max(0, Math.min(100, Math.round(sp.percent))), detail: sp.detail, active: false };
    }
    return null;
  });

  readonly canStart = computed(() => !this.checkpoint() || this.checkpoint()?.status === 'completed');
  readonly hasLines = computed(() => this.store.activeProject().segments.some(
    ({ originalText, translatedText }) => Boolean(originalText.trim() || translatedText.trim())
  ));
  readonly canResume = computed(() => {
    const state = this.checkpoint();
    return !!state && ['paused', 'waiting_review', 'error'].includes(state.status);
  });
  readonly canReset = computed(() => {
    const state = this.checkpoint();
    return !!state && state.status !== 'running';
  });
  readonly pendingNotes = computed(() =>
    this.checkpoint()?.feedbackHistory.filter((entry) => entry.seriesNoteDecision === 'pending') ?? []
  );
  readonly canApproveNotes = computed(() => Boolean(this.store.activeProject().seriesId));
  readonly dubUrl = computed(() => {
    const path = this.checkpoint()?.output?.dub?.dubTrackPath ?? this.store.activeMedia()?.dubTrackPath;
    return path ? this.bridge.getMediaUrl(path) : '';
  });
  readonly lineNumbers = computed(() => new Map(
    this.store.activeProject().segments.map(({ id }, index) => [id, index + 1])
  ));

  readonly speakerStats = computed(() => {
    const counts = new Map<string, { speaker: string; voice: string; count: number }>();
    for (const seg of this.store.activeProject().segments) {
      const spk = (seg.speaker || '').trim();
      if (!spk) continue;
      const prev = counts.get(spk);
      if (prev) prev.count++;
      else counts.set(spk, { speaker: spk, voice: seg.voice || '', count: 1 });
    }
    return [...counts.values()].sort((a, b) => b.count - a.count);
  });

  readonly changedSpeakerIdSet = computed(() =>
    new Set(this.checkpoint()?.combinedSummary?.speakerChangedIds ?? [])
  );

  readonly inspectedLines = computed(() => {
    const segs = this.store.activeProject().segments;
    const filter = this.lineFilter();
    const spkFilter = this.selectedSpeaker();
    const q = this.lineSearch().trim().toLocaleLowerCase('tr');
    const changedIds = this.changedSpeakerIdSet();

    const mapped = segs.map((seg, index) => {
      const dur = Math.max(0.1, seg.end - seg.start);
      const tr = (seg.translatedText || '').trim();
      const isOriginal = /^\[ORİJİNAL\]$/i.test(tr) || /^\[ORIGINAL\]$/i.test(tr);
      const cps = isOriginal ? 0 : tr.length / dur;
      return {
        id: seg.id,
        num: index + 1,
        start: seg.start,
        end: seg.end,
        dur,
        cps,
        speaker: seg.speaker || '—',
        voice: seg.voice || '',
        originalText: seg.originalText || '',
        translatedText: tr,
        speakerReason: seg.speakerReason || '',
        speakingStyle: seg.speakingStyle || '',
        isOriginal,
        isChanged: changedIds.has(seg.id),
        isTight: !isOriginal && cps > 17.5,
        isClipped: seg.dubFit?.status === 'clipped'
      };
    });

    return mapped.filter((item) => {
      if (spkFilter !== 'all' && item.speaker !== spkFilter) return false;
      if (filter === 'changed' && !item.isChanged) return false;
      if (filter === 'original' && !item.isOriginal) return false;
      if (filter === 'tight' && !item.isTight) return false;
      if (q) {
        const hay = `#${item.num} ${item.speaker} ${item.originalText} ${item.translatedText} ${item.speakerReason}`.toLocaleLowerCase('tr');
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  readonly dubStats = computed(() => {
    const segs = this.store.activeProject().segments;
    let dubbed = 0, original = 0, clipped = 0;
    for (const seg of segs) {
      if (/^\[ORİJİNAL\]$/i.test((seg.translatedText || '').trim())) original++;
      if (seg.status === 'dubbed') dubbed++;
      if (seg.dubFit?.status === 'clipped') clipped++;
    }
    return { total: segs.length, dubbed, original, clipped };
  });

  readonly reversedLog = computed(() =>
    [...(this.checkpoint()?.activityLog ?? [])].reverse()
  );

  constructor() {
    effect(() => {
      const stage = this.checkpoint()?.currentStage;
      if (!stage || stage === this.lastAutoStage) return;
      this.lastAutoStage = stage;
      if (stage === 'recon') this.activeTab.set('recon');
      else if (stage === 'combined') this.activeTab.set('combined');
      else if (stage === 'dub' || stage === 'completed') this.activeTab.set('dub');
    });
    effect((onCleanup) => {
      this.referenceScope();
      const audio = this.referenceAudio()?.nativeElement;
      this.playingReferencePath.set('');
      if (audio) onCleanup(() => audio.pause());
    });
  }

  toggle(): void {
    if (this.isOpen()) this.close();
    else this.open();
  }

  open(): void {
    this.selectedMode.set(this.checkpoint()?.mode ?? 'stepped');
    this.feedback.set('');
    this.isOpen.set(true);
    const projectId = this.store.activeProjectId();
    void this.perform(() => this.bridge.getUnifiedPipelineState(projectId));
  }

  close(): void {
    this.isOpen.set(false);
    this.dubAudio()?.nativeElement.pause();
    this.stopReferencePlayback();
    this.clipEnd = undefined;
  }

  jumpToSegment(segmentId: string, _startSec?: number): void {
    this.store.selectSegment(segmentId, true);
  }

  jumpToLineIds(ids: readonly string[]): void {
    const firstId = ids[0];
    if (!firstId) return;
    const seg = this.store.activeProject().segments.find((s) => s.id === firstId);
    this.jumpToSegment(firstId, seg?.start);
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

  loadSpeakerReferences(): void {
    void this.refreshSpeakerReferences();
  }

  changeSpeakerReference(speakerKey: string, clipPath: string | null): void {
    const projectId = this.store.activeProjectId();
    void this.refreshSpeakerReferences(() => this.bridge.setSpeakerRefOverride(projectId, speakerKey, clipPath));
  }

  private async refreshSpeakerReferences(save?: () => Promise<void>): Promise<void> {
    if (this.referenceBusy() || this.busy() || this.store.jobState().running) return;
    const scope = this.referenceScope();
    const project = this.store.activeProject();
    const media = this.store.activeMedia();
    this.referenceBusy.set(true);
    this.referenceFailure.set(null);
    this.stopReferencePlayback();
    try {
      await save?.();
      const bank = await this.bridge.previewSpeakerReferenceBank({
        projectId: project.id,
        seriesId: project.seriesId,
        segments: project.segments,
        sourceFilePath: media?.localFilePath,
        vocalPath: media?.vocalPath
      });
      if (scope === this.referenceScope()) this.loadedReferences.set({ scope, bank });
    } catch {
      if (scope === this.referenceScope()) this.referenceFailure.set({ scope, key: 'pipeline.refs.loadError' });
    } finally {
      this.referenceBusy.set(false);
    }
  }

  async toggleReferencePlayback(clipPath: string): Promise<void> {
    const audio = this.referenceAudio()?.nativeElement;
    if (!audio) return;
    if (this.playingReferencePath() === clipPath) {
      this.stopReferencePlayback();
      return;
    }
    const scope = this.referenceScope();
    this.referenceFailure.set(null);
    audio.src = this.bridge.getMediaUrl(clipPath);
    this.playingReferencePath.set(clipPath);
    try {
      await audio.play();
    } catch (error) {
      if (scope !== this.referenceScope() || this.playingReferencePath() !== clipPath ||
          (error as DOMException)?.name === 'AbortError') return;
      this.playingReferencePath.set('');
      this.referenceFailure.set({ scope, key: 'pipeline.refs.playError' });
    }
  }

  stopReferencePlayback(): void {
    this.referenceAudio()?.nativeElement.pause();
    this.playingReferencePath.set('');
  }

  selectMode(mode: PipelineMode): void {
    this.selectedMode.set(mode);
  }

  start(): void {
    if (this.referenceBusy()) return;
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
        existingDubTrackPath: media?.dubTrackPath, instrumentalPath: media?.instrumentalPath, duration, mode,
        segments: project.segments.map(({
          id, start, end, originalText, translatedText, speaker, speakerReason, prosodyHint, audioEmotion
        }) => ({
          id, start, end, originalText, translatedText, speaker, speakerReason, prosodyHint, audioEmotion,
          text: originalText.trim() || translatedText.trim()
        }))
      });
    });
  }

  pause(projectId = this.store.activeProjectId()): void {
    void this.perform(() => this.bridge.pauseUnifiedPipeline(projectId));
  }

  resume(): void {
    if (this.referenceBusy()) return;
    const projectId = this.store.activeProjectId();
    void this.perform(() => this.resumeAfterSave(projectId));
  }

  private async resumeAfterSave(projectId: string): Promise<PipelineCheckpoint> {
    await this.store.flushPipelineWorkspace();
    return this.bridge.resumeUnifiedPipeline(projectId);
  }

  reset(): void {
    const projectId = this.store.activeProjectId();
    void this.perform(async () => {
      await this.bridge.resetUnifiedPipeline(projectId);
      this.store.clearUnifiedPipelineState(projectId);
      this.feedback.set('');
      this.activeTab.set('recon');
      return null;
    });
  }

  submitFeedback(resume: boolean): void {
    const state = this.checkpoint();
    const text = this.feedback().trim();
    if (!state || state.currentStage === 'completed' || !text || (resume && this.referenceBusy())) return;
    const { projectId, currentStage: stage } = state;
    void this.perform(async () => {
      const updated = await this.bridge.submitPipelineFeedback(projectId, { stage, text });
      this.store.acceptPipelineCheckpoint(updated);
      this.feedback.set('');
      return resume ? this.resumeAfterSave(projectId) : updated;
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

  formatClock(ts: number): string {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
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
