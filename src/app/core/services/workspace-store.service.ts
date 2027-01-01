import { formatUserFacingError, stripElectronIpcPrefix } from '../../../../shared/error-format';
import { I18nService } from './i18n.service';
import { Injectable, NgZone, computed, effect, inject, signal } from '@angular/core';
import {
  AI_VOICES,
  AudioMixMode,
  InspectorTab,
  KEEP_ORIGINAL_MARKER,
  LANGUAGE_OPTIONS,
  MediaAsset,
  PipelineJobState,
  StudioProject,
  SubtitleOverlayMode,
  SubtitleSegment,
  TrackState,
  VoiceVectorMapResult,
  formatSrtTimestamp,
  isKeepOriginalText
} from '../models/workspace.models';
import { ElectronBridgeService } from './electron-bridge.service';
import { STEM_IDS, resolveStemLanes, toggleStem, type StemControls, type StemId, type StemSources } from './stem-mixer';
import { Content } from '../../../../electron/DTOs/content';
import type { AnalyzedLineResult } from '../../../../electron/services/gpt.service';
import type { PipelineCheckpoint } from '../../../../electron/services/dubbing.service';
import { stripInlineAudioTags } from '../../../../shared/inline-audio-tags';
import type {
  ClusterMatchInput,
  VoiceCatalogStatus
} from '../../../../electron/services/voice-calibration.service';

const INITIAL_PROJECT: StudioProject = {
  id: 'proj-main',
  name: 'Yeni MKV Dublaj Projesi',
  sourceLang: 'en',
  targetLang: 'tr',
  updatedAt: 'Hazır',
  activeMediaId: null,
  mediaAssets: [],
  segments: []
};

@Injectable({
  providedIn: 'root'
})
export class WorkspaceStoreService {
  private readonly i18n = inject(I18nService);
  private bridge = inject(ElectronBridgeService);
  private zone = inject(NgZone);

  // Projects & Selection
  readonly projects = signal<StudioProject[]>([{ ...INITIAL_PROJECT, name: this.i18n.instant('studio.project.defaultProject') }]);
  readonly activeProjectId = signal<string>(INITIAL_PROJECT.id);
  readonly selectedSegmentId = signal<string | null>(null);

  // Layout & Inspector UI State
  readonly leftPanelCollapsed = signal<boolean>(false);
  readonly rightPanelCollapsed = signal<boolean>(false);
  readonly inspectorTab = signal<InspectorTab>('segments');
  readonly importModalOpen = signal<boolean>(false);

  // Playback & Preview State
  readonly currentTime = signal<number>(0);
  readonly isPlaying = signal<boolean>(false);
  readonly playbackRate = signal<number>(1);
  readonly audioMixMode = signal<AudioMixMode>('original');
  readonly stemMixerOpen = signal(false);
  readonly stemLoading = signal(false);
  private readonly stemSources = signal<StemSources>({});
  private readonly stemControls = signal<StemControls>({ muted: [] });
  readonly stemLanes = computed(() => resolveStemLanes(this.stemSources(), this.stemControls()));
  readonly stemPlayback = computed(() => this.stemMixerOpen() && this.stemLanes().some(lane => lane.url));

  toggleStemSolo(id: StemId): void {
    if (this.stemSources()[id]?.url) this.stemControls.update(state => toggleStem(state, id, 'solo'));
  }

  toggleStemMute(id: StemId): void {
    if (this.stemSources()[id]?.url) this.stemControls.update(state => toggleStem(state, id, 'mute'));
  }

  resetStemMixer(): void {
    this.stemControls.set({ muted: [] });
  }
  readonly subtitleOverlayMode = signal<SubtitleOverlayMode>('both');

  // Timeline State (zoom = 1 shows ~12s in viewport)
  readonly timelineZoom = signal<number>(1);
  readonly tracks = signal<TrackState[]>([
    { id: 'video', label: 'Video', code: 'V1', muted: false, solo: false, locked: false },
    { id: 'originalAudio', label: 'Orijinal Ses', code: 'A1', muted: false, solo: false, locked: false },
    { id: 'dubAudio', label: 'Türkçe Dublaj', code: 'A2', muted: false, solo: false, locked: false },
    { id: 'subtitles', label: 'Altyazı', code: 'T1', muted: false, solo: false, locked: false }
  ]);

  // Background AI / FFmpeg Job indicator
  readonly jobState = signal<PipelineJobState>({
    running: false,
    label: '',
    progress: 0
  });
  private readonly unifiedPipelineStates = signal<Record<string, PipelineCheckpoint>>({});
  readonly unifiedPipeline = computed(() => this.unifiedPipelineStates()[this.activeProjectId()] ?? null);
  readonly runningUnifiedPipeline = computed(() =>
    Object.values(this.unifiedPipelineStates()).find(({ status }) => status === 'running') ?? null
  );

  // Toast / Status & Error message
  readonly statusMessage = signal<string>('');
  readonly errorMessage = signal<string>('');

  // 2D Voice Vector Map state (cached per projectId)
  readonly voiceVectorMapByProject = signal<Record<string, VoiceVectorMapResult>>({});
  readonly voiceVectorLoading = signal<boolean>(false);
  readonly voiceVectorError = signal<string>('');
  readonly voiceVectorThreshold = signal<number>(0.5);
  readonly activeVoiceVectorMap = computed<VoiceVectorMapResult | null>(
    () => this.voiceVectorMapByProject()[this.activeProjectId()] ?? null
  );

  private readonly vectorUndoStack = signal<
    Array<{
      projectId: string;
      segments: SubtitleSegment[];
      vectorMap: VoiceVectorMapResult | null;
      label: string;
    }>
  >([]);
  readonly canUndoVectorEdit = computed(() =>
    this.vectorUndoStack().some((s) => s.projectId === this.activeProjectId())
  );
  readonly lastVectorUndoLabel = computed(() => {
    const pid = this.activeProjectId();
    const list = this.vectorUndoStack();
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].projectId === pid) return list[i].label;
    }
    return '';
  });

  // Multi-emotion TTS voice calibration status
  readonly voiceCatalogStatus = signal<VoiceCatalogStatus | null>(null);
  readonly voiceCalibrationLoading = signal<boolean>(false);
  readonly partialDubbingSegmentIds = signal<Set<string>>(new Set());

  // Computed selectors
  readonly activeProject = computed<StudioProject>(() => {
    const list = this.projects();
    return list.find((p) => p.id === this.activeProjectId()) ?? list[0];
  });

  readonly activeMedia = computed<MediaAsset | null>(() => {
    const project = this.activeProject();
    if (!project || !project.mediaAssets.length) return null;
    return (
      project.mediaAssets.find((m) => m.id === project.activeMediaId) ??
      project.mediaAssets[0]
    );
  });

  readonly hasPlayableVideo = computed<boolean>(() => {
    const media = this.activeMedia();
    if (!media) return false;
    return Boolean((media.previewUrl || media.objectUrl) && !media.resolution?.includes('Audio'));
  });

  readonly duration = computed<number>(() => {
    const media = this.activeMedia();
    if (media && media.duration > 0) return media.duration;
    const segs = this.activeProject()?.segments ?? [];
    const maxEnd = segs.reduce((acc, s) => Math.max(acc, s.end), 0);
    return Math.max(30, maxEnd + 2);
  });

  readonly activeSegmentAtPlayhead = computed<SubtitleSegment | null>(() => {
    const t = this.currentTime();
    const segs = this.activeProject()?.segments ?? [];
    return segs.find((s) => t >= s.start && t <= s.end) ?? null;
  });

  readonly selectedSegment = computed<SubtitleSegment | null>(() => {
    const id = this.selectedSegmentId();
    const segs = this.activeProject()?.segments ?? [];
    return segs.find((s) => s.id === id) ?? null;
  });

  readonly completionStats = computed(() => {
    const segs = this.activeProject()?.segments ?? [];
    const total = segs.length;
    const translated = segs.filter((s) => s.status === 'translated' || s.status === 'dubbed').length;
    const dubbed = segs.filter((s) => s.status === 'dubbed').length;
    return { total, translated, dubbed };
  });

  private playTimer: ReturnType<typeof setInterval> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private hydrated = false;
  private activeTranscription?: symbol;

  constructor() {
    const stemScope = computed(() => this.stemMixerOpen()
      ? JSON.stringify([this.activeProjectId(), this.activeMedia()?.id]) : '');
    effect(() => {
      stemScope();
      this.resetStemMixer();
      this.stemSources.set({});
    });
    const stemRequest = computed(() => {
      const media = this.stemMixerOpen() && this.activeMedia();
      if (!media) return null;
      const { vocalPath, instrumentalPath, dubTrackPath, backingVocalPath, cleanBackgroundPath } = media;
      const request = {
        projectId: this.activeProjectId(), sourceFilePath: media.localFilePath,
        vocalPath, instrumentalPath, dubTrackPath, backingVocalPath, cleanBackgroundPath,
        segments: this.activeProject().segments.map(({ id, start, end, speaker, originalText, translatedText }) =>
          ({ id, start, end, speaker, originalText, translatedText }))
      };
      const standard: StemSources = {
        vocal: { path: vocalPath, url: media.vocalUrl },
        background: { path: instrumentalPath, url: media.instrumentalUrl },
        dub: { path: dubTrackPath, url: media.dubTrackUrl }
      };
      return { request, standard, mediaId: media.id };
    }, { equal: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
    effect(onCleanup => {
      const input = stemRequest();
      this.stemLoading.set(Boolean(input));
      if (!input) return;
      let stale = false;
      onCleanup(() => { stale = true; });
      const { request, standard } = input;
      void this.bridge.resolveStemPreview(request).catch(() => null).then(paths => {
        if (stale) return;
        const sources: StemSources = {};
        for (const id of STEM_IDS) {
          const original = standard[id];
          const path = paths ? paths[id] : original?.path;
          // Partial dubs reuse the same file. Preserve the revision query and share its waveform.
          const url = path === original?.path && original?.url
            ? original.url : path ? this.bridge.getMediaUrl(path) : undefined;
          if (url) sources[id] = { path, url };
        }
        this.stemSources.set(sources);
        this.stemLoading.set(false);
      });
    });
    this.bridge.onPipelineUpdated((state) => this.zone.run(() => this.acceptPipelineCheckpoint(state)));
    this.bridge.onPipelineProgress((evt) => {
      this.zone.run(() => {
        const pipeline = this.runningUnifiedPipeline();
        const job = this.jobState();
        this.jobState.set({
          projectId: pipeline?.projectId ?? (job.running ? job.projectId : undefined) ?? this.activeProjectId(),
          running: Boolean(pipeline) || evt.progress < 100 || Boolean(evt.paused),
          label: this.pipelineProgressLabel(evt.stage, evt.label, evt.paused),
          progress: evt.progress,
          paused: Boolean(evt.paused)
        });
      });
    });

    this.bridge.onTranslationBatch((batch) => {
      this.zone.run(() => {
        this.applyTranslatedBatch(batch);
      });
    });

    this.bridge.onAnalysisBatch((batch) => {
      this.zone.run(() => {
        this.applyAnalysisBatch(batch);
      });
    });

    this.bridge.onMcpSync((evt) => {
      if (evt.scope !== 'workspace') return;
      this.zone.run(() => {
        void this.reloadFromMcpSync(evt.reason);
      });
    });

    this.hydrateSavedWorkspace();

    effect(() => {
      const projects = this.projects();
      const activeProjectId = this.activeProjectId();
      if (!this.hydrated) return;

      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => {
        const payload = JSON.stringify({ activeProjectId, projects });
        void this.bridge.saveWorkspaceState(payload).then((saved) => {
          if (!saved) this.reportError(undefined, 'Çalışma alanı kaydedilemedi. Disk alanını ve klasör izinlerini kontrol edin.');
        }).catch((error) => this.reportError(error, 'Çalışma alanı kaydedilemedi.'));
      }, 600);
    });
  }

  async flushPipelineWorkspace(): Promise<void> {
    if (!this.hydrated) throw new Error('PIPELINE_WORKSPACE_SAVE_FAILED');
    const pendingSave = this.saveTimer;
    const saved = await this.bridge.saveWorkspaceState(JSON.stringify({
      activeProjectId: this.activeProjectId(), projects: this.projects()
    }));
    if (!saved) throw new Error('PIPELINE_WORKSPACE_SAVE_FAILED');
    if (pendingSave && this.saveTimer === pendingSave) {
      clearTimeout(pendingSave);
      this.saveTimer = null;
    }
  }

  clearUnifiedPipelineState(projectId: string): void {
    this.unifiedPipelineStates.update((states) => {
      const next = { ...states };
      delete next[projectId];
      return next;
    });
  }

  acceptPipelineCheckpoint(state: PipelineCheckpoint): void {
    const previous = this.unifiedPipelineStates()[state.projectId];
    if (previous && previous.updatedAt >= state.updatedAt) return;
    this.unifiedPipelineStates.update((states) => ({ ...states, [state.projectId]: state }));
    if (state.status === 'running') {
      const prevJob = this.jobState();
      const nextProgress = state.stageProgress?.percent
        ?? (state.combinedProgress
          ? Math.round(100 * state.combinedProgress.completedBatches / state.combinedProgress.totalBatches)
          : (prevJob.running ? prevJob.progress : 0));
      this.jobState.set({
        projectId: state.projectId,
        running: true,
        label: state.stageProgress?.detail || this.i18n.instant(`pipeline.stage.${state.currentStage}`),
        progress: nextProgress
      });
    } else if (previous?.status === 'running') {
      this.jobState.set({ running: false, label: '', progress: 0 });
    }

    const { output, projectId, runId } = state;
    if (!output) return;
    const lines = new Map(output.lines.map((line) => [line.id, line]));
    const dubUpdates = new Map(output.dub?.segmentUpdates?.map((update) => [update.id, update]));
    const dubbed = new Set(output.dub?.synthesizedIds);
    const project = this.projects().find(({ id }) => id === projectId);
    const applied = project?.appliedPipelineOutput;
    if (!project || (output.mediaId && !project.mediaAssets.some(({ id }) => id === output.mediaId)) ||
        (applied?.runId === runId && applied.revision >= output.revision)) return;
    const segmentIds = new Set(project.segments.map(({ id }) => id));
    if (output.lines.some(({ id }) => !segmentIds.has(id))) return;

    const track = output.dub?.dubTrackPath;
    const uvr = output.uvr;
    const timings = new Map(uvr?.segmentTimingUpdates?.map((update) => [update.id, update]));
    const hasMediaUpdates = Boolean(track || uvr?.instrumentalPath || uvr?.vocalPath);
    this.projects.update((projects) => projects.map((item) => item.id !== projectId ? item : {
      ...item,
      appliedPipelineOutput: { runId, revision: output.revision },
      mediaAssets: hasMediaUpdates ? item.mediaAssets.map((media) => media.id !== output.mediaId ? media : {
        ...media,
        ...(track ? { dubTrackPath: track, dubTrackUrl: `${this.bridge.getMediaUrl(track)}&v=${state.updatedAt}` } : {}),
        ...(uvr?.instrumentalPath ? {
          instrumentalPath: uvr.instrumentalPath, instrumentalUrl: this.bridge.getMediaUrl(uvr.instrumentalPath),
          backingVocalPath: uvr.backingVocalPath, cleanBackgroundPath: uvr.cleanBackgroundPath
        } : {}),
        ...(uvr?.vocalPath ? { vocalPath: uvr.vocalPath, vocalUrl: this.bridge.getMediaUrl(uvr.vocalPath) } : {})
      }) : item.mediaAssets,
      segments: output.lines.length > 0 || timings.size > 0 || dubUpdates.size > 0 ? item.segments.map((segment) => {
        const timing = timings.get(segment.id);
        const aligned = timing ? {
          ...segment,
          rawStart: segment.rawStart ?? segment.start,
          rawEnd: segment.rawEnd ?? segment.end,
          start: timing.start,
          end: timing.end
        } : segment;
        const line = lines.get(segment.id);
        const dubUpdate = dubUpdates.get(segment.id);
        if (!line) return dubUpdate ? { ...aligned, ...dubUpdate } : aligned;
        const hasDub = dubbed.has(segment.id);
        return {
          ...aligned, ...line, ...dubUpdate, status: hasDub ? 'dubbed' : 'translated',
          dubFit: hasDub ? output.dub?.fitBySegmentId?.[segment.id] : undefined
        };
      }) : item.segments
    }));
    if (track && this.activeProjectId() === projectId && this.activeMedia()?.id === output.mediaId &&
        this.audioMixMode() === 'original') this.audioMixMode.set('mix');
  }

  private async hydrateSavedWorkspace(): Promise<void> {
    try {
      const raw = await this.bridge.loadWorkspaceState();
      if (raw) {
        const parsed = JSON.parse(raw) as {
          activeProjectId?: string;
          projects?: StudioProject[];
        };
        if (Array.isArray(parsed.projects) && parsed.projects.length > 0) {
          this.projects.set(parsed.projects);
          const validActive =
            parsed.activeProjectId &&
            parsed.projects.some((p) => p.id === parsed.activeProjectId)
              ? parsed.activeProjectId
              : parsed.projects[0].id;
          this.activeProjectId.set(validActive);
          const activeProj = parsed.projects.find((p) => p.id === validActive);
          this.selectedSegmentId.set(activeProj?.segments?.[0]?.id ?? null);
          this.statusMessage.set(this.i18n.instant('studio.feedback.projectRestored', { name: activeProj?.name ?? '' }));
        }
      }
    } catch (error) {
      this.reportError(error, 'Çalışma alanı yüklenemedi.');
    } finally {
      this.hydrated = true;
    }
  }

  private async reloadFromMcpSync(reason?: string): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.hydrated = false;
    try {
      const raw = await this.bridge.loadWorkspaceState();
      if (raw) {
        const parsed = JSON.parse(raw) as {
          activeProjectId?: string;
          projects?: StudioProject[];
        };
        if (Array.isArray(parsed.projects) && parsed.projects.length > 0) {
          this.projects.set(parsed.projects);
          if (reason) {
            this.statusMessage.set(this.i18n.instant('studio.feedback.mcpSynced', { reason }));
          }
        }
      }
    } catch (error) {
      this.reportError(error, 'Çalışma alanı yenilenemedi.');
    } finally {
      queueMicrotask(() => {
        this.hydrated = true;
      });
    }
  }

  private reportError(error: unknown, fallback: string): void {
    const { message, isAbort } = formatUserFacingError(error, fallback);
    this.errorMessage.set(isAbort ? '' : message);
    this.statusMessage.set(isAbort ? this.i18n.instant('studio.feedback.cancelled') : message);
  }

  clearError(): void {
    this.errorMessage.set('');
  }

  async togglePauseActiveJob(): Promise<void> {
    const state = this.jobState();
    if (!state.running) return;
    try {
      if (state.paused) await this.bridge.resumePipeline();
      else await this.bridge.pausePipeline();
    } catch (error) {
      this.reportError(error, 'İşlem duraklatılamadı veya devam ettirilemedi.');
    }
  }

  async cancelActiveJob(): Promise<void> {
    if (!this.jobState().running) return;
    try {
      await this.bridge.cancelPipeline();
      this.activeTranscription = undefined;
      this.jobState.set({ running: false, label: '', progress: 0, paused: false });
      this.errorMessage.set('');
      this.statusMessage.set(this.i18n.instant('studio.feedback.cancelled'));
    } catch (error) {
      this.reportError(error, 'İşlem iptal edilemedi.');
    }
  }

  private pipelineProgressLabel(stage: string, detail: string, paused?: boolean): string {
    if (this.i18n.lang() === 'tr') return detail;
    if (paused) return this.i18n.instant('studio.progress.paused');
    const key = 'studio.progress.' + stage;
    const label = this.i18n.instant(key);
    return label === key ? this.i18n.instant('studio.progress.working') : label;
  }

  private applyAnalysisBatch(batch: AnalyzedLineResult[]): void {
    if (!batch.length) return;
    const byId = new Map(batch.map((r) => [r.id, r]));
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        return {
          ...p,
          updatedAt: 'Az önce',
          segments: p.segments.map((s) => {
            const info = byId.get(s.id);
            if (!info) return s;
            return {
              ...s,
              speaker: info.speaker,
              voice: info.voice,
              speakingStyle: info.speakingStyle,
              speakerReason: info.speakerReason,
              ...(info.prosodyHint ? { prosodyHint: info.prosodyHint } : {}),
              ...(info.audioEmotion ? { audioEmotion: info.audioEmotion } : {}),
              ...(typeof info.volume === 'number' ? { volume: info.volume } : {}),
              ...(info.forceInstructions === true && s.forceInstructions !== false
                ? { forceInstructions: true }
                : {})
            };
          })
        };
      })
    );
  }

  applyVoiceToSpeaker(speaker: string, voice: string): void {
    const targetSpeaker = speaker.trim().toLowerCase();
    if (!targetSpeaker) return;
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        return {
          ...p,
          updatedAt: 'Az önce',
          segments: p.segments.map((s) =>
            s.speaker.trim().toLowerCase() === targetSpeaker ? { ...s, voice } : s
          )
        };
      })
    );
    this.statusMessage.set(this.i18n.instant('studio.feedback.voiceApplied', { speaker, voice }));
  }

  private applyTranslatedBatch(batch: Array<{ id: string; translatedText: string }>): void {
    if (!batch.length) return;
    const byId = new Map(batch.map((r) => [r.id, r.translatedText]));
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        return {
          ...p,
          updatedAt: 'Az önce',
          segments: p.segments.map((s) => {
            const translated = byId.get(s.id);
            if (!translated) return s;
            return {
              ...s,
              translatedText: translated,
              status: s.status === 'draft' ? 'translated' : s.status
            };
          })
        };
      })
    );
  }

  // --- Project actions ---
  selectProject(projectId: string): void {
    this.pause();
    this.activeProjectId.set(projectId);
    const proj = this.projects().find((p) => p.id === projectId);
    this.currentTime.set(0);
    this.selectedSegmentId.set(proj?.segments[0]?.id ?? null);
    this.statusMessage.set(this.i18n.instant('studio.feedback.projectOpened', { name: proj?.name ?? '' }));
  }

  createProject(name: string): void {
    const trimmed = name.trim() || this.i18n.instant('studio.project.numberedProject', { number: this.projects().length + 1 });
    const id = `proj-${Date.now()}`;
    const newProj: StudioProject = {
      id,
      name: trimmed,
      sourceLang: 'en',
      targetLang: 'tr',
      updatedAt: 'Az önce',
      activeMediaId: null,
      mediaAssets: [],
      segments: []
    };
    this.projects.update((list) => [newProj, ...list]);
    this.selectProject(id);
  }

  renameProject(projectId: string, name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    this.projects.update((list) =>
      list.map((p) => (p.id === projectId ? { ...p, name: trimmed, updatedAt: 'Az önce' } : p))
    );
    this.statusMessage.set(this.i18n.instant('studio.feedback.projectRenamed', { name: trimmed }));
  }

  async openProjectFolder(projectId?: string): Promise<void> {
    try {
      if (!(await this.bridge.openProjectFolder(projectId))) {
        throw new Error('Proje klasörü açılamadı. Klasör yolunu ve izinlerini kontrol edin.');
      }
    } catch (error) {
      this.reportError(error, 'Proje klasörü açılamadı.');
    }
  }

  deleteProject(projectId: string): void {
    if (this.runningUnifiedPipeline()?.projectId === projectId) return;
    const existing = this.projects();
    const target = existing.find((p) => p.id === projectId);
    if (!target) return;

    const remaining = existing.filter((p) => p.id !== projectId);
    if (remaining.length === 0) {
      const fresh: StudioProject = {
        id: `proj-${Date.now()}`,
        name: this.i18n.instant('studio.project.defaultProject'),
        sourceLang: 'en',
        targetLang: 'tr',
        updatedAt: 'Hazır',
        activeMediaId: null,
        mediaAssets: [],
        segments: []
      };
      this.pause();
      this.projects.set([fresh]);
      this.activeProjectId.set(fresh.id);
      this.selectedSegmentId.set(null);
      this.currentTime.set(0);
    } else {
      this.pause();
      this.projects.set(remaining);
      if (this.activeProjectId() === projectId) {
        this.selectProject(remaining[0].id);
      }
    }

    // Delete project folder AFTER switching away so <video>/<audio> release Windows file locks first
    setTimeout(() => {
      void this.bridge.deleteProjectFiles(projectId).then((deleted) => {
        if (!deleted) this.reportError(undefined, 'Proje dosyaları silinemedi. Dosyaları kullanan uygulamaları kapatın.');
      }).catch((error) => this.reportError(error, 'Proje dosyaları silinemedi.'));
    }, 300);

    this.statusMessage.set(this.i18n.instant('studio.feedback.projectDeleted', { name: target.name }));
  }

  deleteMediaAsset(mediaId: string): void {
    const activeId = this.activeProjectId();
    this.pause();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        const nextAssets = p.mediaAssets.filter((m) => m.id !== mediaId);
        const nextActive =
          p.activeMediaId === mediaId ? (nextAssets[0]?.id ?? null) : p.activeMediaId;
        return {
          ...p,
          updatedAt: 'Az önce',
          mediaAssets: nextAssets,
          activeMediaId: nextActive
        };
      })
    );
    this.currentTime.set(0);
    this.statusMessage.set(this.i18n.instant('studio.feedback.mediaRemoved'));
  }

  updateActiveProjectMeta(patch: Partial<Pick<StudioProject, 'name' | 'sourceLang' | 'targetLang'>>): void {
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => (p.id === activeId ? { ...p, ...patch, updatedAt: 'Az önce' } : p))
    );
  }

  // --- Media actions ---
  selectMediaAsset(mediaId: string): void {
    const activeId = this.activeProjectId();
    this.pause();
    this.currentTime.set(0);
    this.projects.update((list) =>
      list.map((p) => (p.id === activeId ? { ...p, activeMediaId: mediaId } : p))
    );
  }

  async importFromUrl(url: string): Promise<MediaAsset> {
    const info: Content = await this.bridge.getContent(url);
    const asset: MediaAsset = {
      id: `media-${Date.now()}`,
      title: info.title || 'Web Medyası',
      sourceType: 'url',
      sourcePathOrUrl: info.webpage_url || url,
      thumbnailUrl: info.thumbnail,
      duration: info.duration && info.duration > 0 ? info.duration : 120,
      resolution: info.resolution || (info.width && info.height ? `${info.width}×${info.height}` : 'HD'),
      uploader: info.uploader || info.channel || 'Web',
      formatLabel: (info.ext || 'mp4').toUpperCase(),
      addedAt: 'Az önce'
    };

    this.attachMediaToActiveProject(asset);
    return asset;
  }

  async importLocalViaDialog(): Promise<MediaAsset | null> {
    this.errorMessage.set('');
    const selected = await this.bridge.selectMediaFile().catch((error) => {
      this.reportError(error, this.i18n.instant('studio.feedback.mediaFailed'));
      return null;
    });
    if (!selected) return null;
    return this.importLocalFilePath(selected.path);
  }

  async importDroppedFile(file: File): Promise<MediaAsset | null> {
    this.errorMessage.set('');
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const realPath = this.bridge.getPathForFile(file);

    if (ext === 'srt') {
      if (realPath && this.bridge.isElectron) {
        await this.importExternalSrt(realPath);
      } else {
        const text = await file.text();
        const segs = this.parseSrtFallback(text);
        this.replaceActiveSegments(segs);
        this.statusMessage.set(this.i18n.instant('studio.feedback.subtitlesLoaded', { count: segs.length }));
      }
      return null;
    }

    if (realPath && this.bridge.isElectron) {
      return this.importLocalFilePath(realPath);
    }

    // Browser-only fallback when not running inside Electron
    const isAudio = file.type.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg'].includes(ext);
    const objectUrl = URL.createObjectURL(file);
    const asset: MediaAsset = {
      id: `media-${Date.now()}`,
      title: file.name,
      sourceType: 'local',
      sourcePathOrUrl: file.name,
      objectUrl,
      previewUrl: objectUrl,
      duration: 60,
      resolution: isAudio ? 'Audio' : 'Video',
      uploader: 'Tarayıcı Önizleme',
      formatLabel: ext.toUpperCase(),
      fileSizeBytes: file.size,
      addedAt: 'Az önce'
    };

    this.attachMediaToActiveProject(asset);
    return asset;
  }

  async importLocalFilePath(filePath: string): Promise<MediaAsset | null> {
    this.errorMessage.set('');
    const ext = filePath.split('.').pop()?.toLowerCase() || '';

    if (ext === 'srt') {
      await this.importExternalSrt(filePath);
      return null;
    }

    const activeId = this.activeProjectId();
    this.jobState.set({ projectId: activeId, running: true, label: this.i18n.instant('studio.feedback.inspectMedia'), progress: 10 });

    try {
      const probe = await this.bridge.inspectMedia(filePath);
      const firstTextTrack = probe.subtitleTracks.find((t) => t.isTextBased) ?? null;

      const assetId = `media-${Date.now()}`;
      const asset: MediaAsset = {
        id: assetId,
        title: probe.fileName,
        sourceType: 'local',
        sourcePathOrUrl: probe.filePath,
        localFilePath: probe.filePath,
        duration: probe.duration > 0 ? probe.duration : 60,
        resolution: probe.resolution,
        videoCodec: probe.videoCodec,
        audioCodec: probe.audioCodec,
        uploader: 'Yerel Disk',
        formatLabel: `${ext.toUpperCase()}${probe.videoCodec ? ' • ' + probe.videoCodec.toUpperCase() : ''}`,
        fileSizeBytes: probe.fileSize,
        subtitleTracks: probe.subtitleTracks,
        activeSubtitleTrackIndex: firstTextTrack ? firstTextTrack.streamIndex : null,
        addedAt: 'Az önce'
      };

      this.attachMediaToActiveProject(asset);

      // Update project name if it's still the default name
      if (this.activeProject().name === 'Yeni MKV Dublaj Projesi') {
        const cleanTitle = probe.fileName.replace(/\.[^.]+$/, '');
        this.updateActiveProjectMeta({ name: cleanTitle });
      }

      // Extract first embedded text subtitle track automatically if present
      if (firstTextTrack) {
        const segments = await this.bridge.extractSubtitleTrack(
          probe.filePath,
          firstTextTrack.streamIndex
        );
        this.replaceActiveSegments(segments);
        if (firstTextTrack.language && firstTextTrack.language !== 'und') {
          const lang2 = firstTextTrack.language.slice(0, 2).toLowerCase();
          if (['en', 'tr', 'de', 'es', 'fr', 'ja'].includes(lang2)) {
            this.updateActiveProjectMeta({ sourceLang: lang2 });
          }
        }
      }

      // Prepare browser-playable preview (remuxes MKV -> MP4 if needed)
      const previewPath = await this.bridge.preparePreview(probe.filePath, activeId);
      const previewUrl = `${this.bridge.getMediaUrl(previewPath)}&v=${Date.now()}`;
      this.patchMediaAsset(assetId, { previewUrl, objectUrl: previewUrl });

      this.jobState.set({ running: false, label: '', progress: 0 });

      if (firstTextTrack) {
        this.statusMessage.set(
          this.i18n.instant('studio.feedback.embeddedLoaded', { file: probe.fileName, count: this.activeProject().segments.length })
        );
      } else if (probe.subtitleTracks.length > 0) {
        this.statusMessage.set(
          this.i18n.instant('studio.feedback.imageSubtitles', { file: probe.fileName })
        );
      } else {
        this.statusMessage.set(
          this.i18n.instant('studio.feedback.noSubtitles', { file: probe.fileName })
        );
      }

      return this.activeMedia();
    } catch (err) {
      this.reportError(err, this.i18n.instant('studio.feedback.mediaFailed'));
      this.jobState.set({ running: false, label: '', progress: 0 });
      return null;
    }
  }

  async selectSubtitleTrack(streamIndex: number): Promise<void> {
    const media = this.activeMedia();
    if (!media?.localFilePath) return;

    this.errorMessage.set('');
    this.jobState.set({ projectId: this.activeProjectId(), running: true, label: this.i18n.instant('studio.feedback.extractTrack'), progress: 25 });
    try {
      const segments = await this.bridge.extractSubtitleTrack(media.localFilePath, streamIndex);
      this.replaceActiveSegments(segments);
      this.patchMediaAsset(media.id, { activeSubtitleTrackIndex: streamIndex });
      this.statusMessage.set(this.i18n.instant('studio.feedback.trackLoaded', { count: segments.length }));
    } catch (err) {
      this.reportError(err, this.i18n.instant('studio.feedback.trackFailed'));
    } finally {
      this.jobState.set({ running: false, label: '', progress: 0 });
    }
  }

  async importExternalSrt(filePath?: string): Promise<void> {
    this.errorMessage.set('');
    try {
      const segments = await this.bridge.importSrtFile(filePath);
      if (!segments) return;
      // Treat externally dropped/loaded SRT as ready-to-dub translated lines too
      const readySegments: SubtitleSegment[] = segments.map((s) => ({
        ...s,
        translatedText: s.translatedText || s.originalText,
        status: 'translated'
      }));
      this.replaceActiveSegments(readySegments);
      this.statusMessage.set(this.i18n.instant('studio.feedback.srtLoaded', { count: readySegments.length }));
    } catch (err) {
      this.reportError(err, this.i18n.instant('studio.feedback.srtReadFailed'));
    }
  }

  async transcribeActiveMedia(): Promise<void> {
    const media = this.activeMedia();
    if (!media?.localFilePath || this.jobState().running) return;

    const project = this.activeProject();
    const transcription = Symbol();
    this.activeTranscription = transcription;
    this.errorMessage.set('');
    this.statusMessage.set('');
    this.jobState.set({ projectId: project.id, running: true, label: this.i18n.instant('studio.progress.stt'), progress: 5 });
    try {
      const { segments, detectedLanguage } = await this.bridge.transcribeMediaToSubtitles({
        mediaPath: media.localFilePath, vocalPath: media.vocalPath, sourceLang: 'auto'
      });
      if (this.activeTranscription !== transcription || this.activeProjectId() !== project.id ||
          this.activeMedia()?.id !== media.id || this.activeProject().segments !== project.segments) return;
      if (!segments.length) {
        this.statusMessage.set(this.i18n.instant('studio.feedback.sttNoSpeech'));
        return;
      }

      this.replaceActiveSegments(segments.map((segment) => ({
        ...segment, speaker: 'Konuşmacı 1', translatedText: '', voice: 'nova', status: 'draft'
      })));
      this.patchMediaAsset(media.id, { activeSubtitleTrackIndex: null, dubTrackPath: undefined, dubTrackUrl: undefined });
      this.audioMixMode.set('original');
      if (detectedLanguage && LANGUAGE_OPTIONS.some((option) => option.code === detectedLanguage)) {
        this.updateActiveProjectMeta({ sourceLang: detectedLanguage });
      }
      this.inspectorTab.set('segments');
      this.statusMessage.set(this.i18n.instant('studio.feedback.sttLoaded', { count: segments.length }));
    } catch (error) {
      if (this.activeTranscription !== transcription) return;
      const detail = stripElectronIpcPrefix(error instanceof Error ? error.message : '');
      const key = detail.includes('FASTER_WHISPER_NOT_INSTALLED') ? 'sttMissingFasterWhisper'
        : detail.includes('PYTHON_NOT_AVAILABLE') ? 'sttMissingPython'
        : detail.includes('STT_OPENAI_KEY_REQUIRED') ? 'sttMissingOpenAiKey'
        : detail.includes('STT_OPENROUTER_KEY_REQUIRED') ? 'sttMissingOpenRouterKey'
        : 'sttFailed';
      const fallback = this.i18n.instant('studio.feedback.' + key);
      this.reportError(key === 'sttFailed' ? error : fallback, fallback);
    } finally {
      if (this.activeTranscription === transcription) {
        this.activeTranscription = undefined;
        this.jobState.set({ running: false, label: '', progress: 0 });
      }
    }
  }

  updateActiveMediaDuration(duration: number): void {
    if (!Number.isFinite(duration) || duration <= 0) return;
    const activeMediaId = this.activeMedia()?.id;
    if (!activeMediaId) return;
    this.patchMediaAsset(activeMediaId, { duration: Math.round(duration * 10) / 10 });
  }

  private patchMediaAsset(mediaId: string, patch: Partial<MediaAsset>): void {
    const activeProjId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeProjId) return p;
        return {
          ...p,
          mediaAssets: p.mediaAssets.map((m) => (m.id === mediaId ? { ...m, ...patch } : m))
        };
      })
    );
  }

  private replaceActiveSegments(segments: SubtitleSegment[]): void {
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => (p.id === activeId ? { ...p, segments, updatedAt: 'Az önce' } : p))
    );
    this.selectedSegmentId.set(segments[0]?.id ?? null);
  }

  private attachMediaToActiveProject(asset: MediaAsset): void {
    const activeId = this.activeProjectId();
    this.pause();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        return {
          ...p,
          updatedAt: 'Az önce',
          activeMediaId: asset.id,
          mediaAssets: [asset, ...p.mediaAssets]
        };
      })
    );
    this.currentTime.set(0);
    this.statusMessage.set(this.i18n.instant('studio.feedback.mediaAdded', { title: asset.title }));
  }

  // --- Playback controls ---
  togglePlay(): void {
    if (this.isPlaying()) {
      this.pause();
    } else {
      this.play();
    }
  }

  play(): void {
    if (this.isPlaying()) return;
    if (this.currentTime() >= this.duration() - 0.05) {
      this.currentTime.set(0);
    }
    this.isPlaying.set(true);

    // Only use virtual timer when there's no real HTML5 video driving playback
    if (!this.hasPlayableVideo()) {
      const stepMs = 50;
      this.playTimer = setInterval(() => {
        const next = this.currentTime() + (stepMs / 1000) * this.playbackRate();
        if (next >= this.duration()) {
          this.currentTime.set(this.duration());
          this.pause();
        } else {
          this.currentTime.set(next);
        }
      }, stepMs);
    }
  }

  pause(): void {
    this.isPlaying.set(false);
    if (this.playTimer) {
      clearInterval(this.playTimer);
      this.playTimer = null;
    }
  }

  syncTimeFromMedia(seconds: number): void {
    if (Number.isFinite(seconds)) {
      this.currentTime.set(seconds);
    }
  }

  onMediaEnded(): void {
    this.pause();
    this.currentTime.set(this.duration());
  }

  seek(seconds: number): void {
    const clamped = Math.max(0, Math.min(this.duration(), seconds));
    this.currentTime.set(clamped);
  }

  skip(deltaSeconds: number): void {
    this.seek(this.currentTime() + deltaSeconds);
  }

  // --- Track controls ---
  toggleTrackFlag(trackId: TrackState['id'], flag: 'muted' | 'solo' | 'locked'): void {
    this.tracks.update((list) =>
      list.map((t) => {
        if (t.id !== trackId) return t;
        const nextVal = !t[flag];
        if (flag === 'solo' && nextVal) {
          return { ...t, solo: true, muted: false };
        }
        if (flag === 'muted' && nextVal) {
          return { ...t, muted: true, solo: false };
        }
        return { ...t, [flag]: nextVal };
      })
    );
  }

  isTrackEffectivelyMuted(trackId: TrackState['id']): boolean {
    const list = this.tracks();
    const target = list.find((t) => t.id === trackId);
    if (!target) return false;

    if (trackId === 'originalAudio' || trackId === 'dubAudio') {
      const anyAudioSolo = list.some(
        (t) => (t.id === 'originalAudio' || t.id === 'dubAudio') && t.solo
      );
      if (anyAudioSolo) {
        return !target.solo;
      }
      return target.muted;
    }

    return target.muted;
  }

  adjustZoom(delta: number): void {
    this.timelineZoom.update((z) => {
      const factor = delta > 0 ? 1.35 : 1 / 1.35;
      const next = Math.round(z * factor * 1000) / 1000;
      return Math.max(0.01, Math.min(8, next));
    });
  }

  setTimelineZoom(zoom: number): void {
    this.timelineZoom.set(Math.max(0.01, Math.min(8, Math.round(zoom * 1000) / 1000)));
  }

  fitTimelineToDuration(): void {
    const dur = Math.max(12, this.duration());
    this.setTimelineZoom(12 / dur);
  }

  // --- Segment actions ---
  selectSegment(segmentId: string, seekToStart = true): void {
    this.selectedSegmentId.set(segmentId);
    if (seekToStart) {
      const seg = this.activeProject().segments.find((s) => s.id === segmentId);
      if (seg) {
        this.seek(seg.start);
      }
    }
  }

  jumpToSegmentAndPlay(segmentId: string, switchToSegmentsTab = true): void {
    const seg = this.activeProject().segments.find((s) => s.id === segmentId);
    if (!seg) return;
    this.selectedSegmentId.set(segmentId);
    this.seek(seg.start);
    this.play();
    if (switchToSegmentsTab) {
      this.inspectorTab.set('segments');
    }
  }

  async loadVoiceVectors(forceRefresh = false): Promise<void> {
    const project = this.activeProject();
    const media = this.activeMedia();
    if (!media?.localFilePath) {
      this.voiceVectorError.set(this.i18n.instant('studio.feedback.vectorNeedsVideo'));
      return;
    }
    if (project.segments.length === 0) {
      this.voiceVectorError.set(this.i18n.instant('studio.feedback.vectorNeedsSubtitles'));
      return;
    }
    if (this.voiceVectorLoading()) return;

    this.voiceVectorLoading.set(true);
    this.voiceVectorError.set('');
    try {
      const res = await this.bridge.extractVoiceVectors({
        projectId: project.id,
        projectName: project.name,
        seriesId: project.seriesId || undefined,
        episodeKey: project.episodeKey,
        sourceFilePath: media.localFilePath,
        segments: project.segments.map((s) => ({
          id: s.id, start: s.start, end: s.end,
          speaker: s.status === 'draft' && s.speaker === 'Konuşmacı 1' ? undefined : s.speaker,
          speakerReason: s.speakerReason,
          originalText: s.originalText,
          translatedText: s.translatedText
        })),
        distanceThreshold: this.voiceVectorThreshold(),
        forceRefresh
      });
      this.voiceVectorMapByProject.update((map) => ({
        ...map,
        [project.id]: res
      }));
      this.statusMessage.set(
        this.i18n.instant('studio.feedback.vectorsReady', { processed: res.embeddedSegments, total: res.totalSegments, clusters: res.clusters.length, cache: res.cached ? this.i18n.instant('studio.feedback.cached') : '' })
      );
    } catch (err) {
      const error = formatUserFacingError(err, this.i18n.instant('studio.feedback.vectorsFailed'));
      if (error.isAbort) this.reportError(err, error.message);
      else this.voiceVectorError.set(error.message);
    } finally {
      this.voiceVectorLoading.set(false);
    }
  }

  updateSegment(segmentId: string, patch: Partial<SubtitleSegment>): void {
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        const segments = p.segments
          .map((s) => s.id === segmentId ? {
            ...s,
            ...(patch.speaker !== undefined && patch.speaker !== s.speaker ? { speakerReason: undefined } : {}),
            ...patch
          } : s)
          .sort((a, b) => a.start - b.start);
        return { ...p, segments, updatedAt: 'Az önce' };
      })
    );
  }

  updateSegmentsBatch(
    segmentIds: string[],
    patch: Partial<Pick<SubtitleSegment, 'speaker' | 'voice'>>
  ): void {
    if (!segmentIds.length) return;
    const idSet = new Set(segmentIds);
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        const segments = p.segments.map((s) => idSet.has(s.id) ? {
          ...s,
          ...patch,
          speakerReason: patch.speaker !== undefined && patch.speaker !== s.speaker ? undefined : s.speakerReason
        } : s);
        return { ...p, segments, updatedAt: 'Az önce' };
      })
    );
    const parts: string[] = [];
    if (patch.speaker) parts.push(`"${patch.speaker}"`);
    if (patch.voice) parts.push(this.i18n.instant('studio.feedback.voiceUpdated', { voice: patch.voice }));
    this.statusMessage.set(this.i18n.instant('studio.feedback.linesUpdated', { count: segmentIds.length, changes: parts.join(' • ') }));
  }

  mergeVoiceVectorClusters(sourceClusterIds: string[], targetClusterId: string): void {
    const projectId = this.activeProjectId();
    const current = this.voiceVectorMapByProject()[projectId];
    if (!current || !targetClusterId || sourceClusterIds.length === 0) return;

    const srcSet = new Set(sourceClusterIds.filter((id) => id !== targetClusterId));
    if (srcSet.size === 0) return;

    const nextPoints = current.points.map((p) =>
      srcSet.has(p.clusterId) ? { ...p, clusterId: targetClusterId } : p
    );

    // Recompute target cluster centroid (2D) & count, drop absorbed clusters
    const targetMembers = nextPoints.filter((p) => p.clusterId === targetClusterId);
    const avgX =
      targetMembers.length > 0
        ? targetMembers.reduce((sum, p) => sum + p.x, 0) / targetMembers.length
        : 0;
    const avgY =
      targetMembers.length > 0
        ? targetMembers.reduce((sum, p) => sum + p.y, 0) / targetMembers.length
        : 0;

    const nextClusters = current.clusters
      .filter((c) => !srcSet.has(c.clusterId))
      .map((c) =>
        c.clusterId === targetClusterId
          ? {
              ...c,
              count: targetMembers.length,
              x: Math.round(avgX * 10000) / 10000,
              y: Math.round(avgY * 10000) / 10000
            }
          : c
      );

    this.voiceVectorMapByProject.update((map) => ({
      ...map,
      [projectId]: {
        ...current,
        points: nextPoints,
        clusters: nextClusters
      }
    }));
  }

  reassignVoiceVectorPoint(segmentId: string, targetClusterId: string): void {
    const projectId = this.activeProjectId();
    const current = this.voiceVectorMapByProject()[projectId];
    if (!current || !segmentId || !targetClusterId) return;

    const nextPoints = current.points.map((p) =>
      p.segmentId === segmentId ? { ...p, clusterId: targetClusterId } : p
    );

    const counts = new Map<string, number>();
    for (const p of nextPoints) {
      counts.set(p.clusterId, (counts.get(p.clusterId) || 0) + 1);
    }

    const nextClusters = current.clusters
      .map((c) => ({ ...c, count: counts.get(c.clusterId) || 0 }))
      .filter((c) => c.count > 0);

    this.voiceVectorMapByProject.update((map) => ({
      ...map,
      [projectId]: {
        ...current,
        points: nextPoints,
        clusters: nextClusters
      }
    }));
  }

  pushVectorUndoSnapshot(label: string): void {
    const project = this.activeProject();
    const vecMap = this.activeVoiceVectorMap();
    const snap = {
      projectId: project.id,
      segments: project.segments.map((s) => ({ ...s })),
      vectorMap: vecMap
        ? {
            ...vecMap,
            points: vecMap.points.map((p) => ({ ...p, nearest: p.nearest.map((n) => ({ ...n })) })),
            clusters: vecMap.clusters.map((c) => ({ ...c, similarities: { ...c.similarities } }))
          }
        : null,
      label
    };
    this.vectorUndoStack.update((stack) => [...stack.slice(-29), snap]);
  }

  undoVectorEdit(): boolean {
    const pid = this.activeProjectId();
    const stack = this.vectorUndoStack();
    let idx = -1;
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].projectId === pid) {
        idx = i;
        break;
      }
    }
    if (idx === -1) return false;

    const snap = stack[idx];
    this.vectorUndoStack.set([...stack.slice(0, idx), ...stack.slice(idx + 1)]);

    this.projects.update((list) =>
      list.map((p) =>
        p.id === pid ? { ...p, segments: snap.segments, updatedAt: 'Az önce' } : p
      )
    );
    if (snap.vectorMap) {
      this.voiceVectorMapByProject.update((map) => ({
        ...map,
        [pid]: snap.vectorMap!
      }));
    }
    this.statusMessage.set(this.i18n.instant('studio.feedback.undone', { action: snap.label }));
    return true;
  }

  async loadVoiceCatalogStatus(): Promise<void> {
    if (!this.bridge.isElectron) return;
    try {
      const status = await this.bridge.getVoiceCatalogStatus();
      this.voiceCatalogStatus.set(status);
    } catch (error) {
      this.reportError(error, 'Ses kataloğu yüklenemedi.');
    }
  }

  async calibrateVoiceProfiles(force = false): Promise<void> {
    if (!this.bridge.isElectron || this.voiceCalibrationLoading()) return;
    this.voiceCalibrationLoading.set(true);
    this.statusMessage.set(this.i18n.instant('studio.feedback.calibrating'));
    try {
      const status = await this.bridge.calibrateVoiceProfiles(force);
      this.voiceCatalogStatus.set(status);
      this.statusMessage.set(
        this.i18n.instant('studio.feedback.calibrated', { calibrated: status.calibratedCount, total: status.totalVoices, provider: status.providerGroup.toUpperCase() })
      );
    } catch (err) {
      this.reportError(err, this.i18n.instant('studio.feedback.calibrationFailed', { error: '' }));
    } finally {
      this.voiceCalibrationLoading.set(false);
    }
  }

  async autoMatchClusterVoices(): Promise<void> {
    if (!this.bridge.isElectron) return;
    const project = this.activeProject();
    let vecMap = this.activeVoiceVectorMap();
    if (!vecMap || vecMap.clusters.length === 0) {
      this.statusMessage.set(this.i18n.instant('studio.feedback.vectorRequired'));
      return;
    }

    // If cached vector map predates centroid storage, refresh it automatically
    const hasCentroids = vecMap.clusters.some((c) => Array.isArray(c.centroid) && c.centroid.length > 0);
    if (!hasCentroids) {
      await this.loadVoiceVectors(true);
      vecMap = this.activeVoiceVectorMap();
      if (!vecMap || vecMap.clusters.length === 0) return;
    }

    const segById = new Map(project.segments.map((s) => [s.id, s]));
    const femaleVoiceIds = new Set(
      AI_VOICES.filter((v) => v.gender === 'female').map((v) => v.id.toLowerCase())
    );

    const segIdsByCluster = new Map<string, string[]>();
    for (const pt of vecMap.points) {
      const list = segIdsByCluster.get(pt.clusterId) ?? [];
      list.push(pt.segmentId);
      segIdsByCluster.set(pt.clusterId, list);
    }

    const inputs: ClusterMatchInput[] = [];
    for (const cl of vecMap.clusters) {
      const sids = segIdsByCluster.get(cl.clusterId) ?? [];
      if (sids.length === 0) continue;
      let femaleVotes = 0;
      let maleVotes = 0;
      for (const sid of sids) {
        const seg = segById.get(sid);
        if (!seg?.voice) continue;
        if (femaleVoiceIds.has(seg.voice.toLowerCase())) femaleVotes++;
        else maleVotes++;
      }
      const gender: 'female' | 'male' =
        femaleVotes > maleVotes
          ? 'female'
          : maleVotes > femaleVotes
            ? 'male'
            : (cl.medianPitchHz ?? 160) >= 175
              ? 'female'
              : 'male';

      inputs.push({
        clusterId: cl.clusterId,
        centroid: cl.centroid ?? [],
        pitchHz: cl.medianPitchHz ?? undefined,
        count: cl.count,
        gender
      });
    }

    if (inputs.length === 0) return;

    try {
      const result = await this.bridge.autoMatchClusterVoices(inputs);
      this.pushVectorUndoSnapshot('Otomatik akustik ses eşleştirme');

      const voiceBySegId = new Map<string, string>();
      for (const [cid, match] of Object.entries(result.assignments)) {
        const sids = segIdsByCluster.get(cid) ?? [];
        for (const sid of sids) {
          voiceBySegId.set(sid, match.voice);
        }
      }

      if (voiceBySegId.size > 0) {
        this.projects.update((list) =>
          list.map((p) => {
            if (p.id !== project.id) return p;
            return {
              ...p,
              updatedAt: 'Az önce',
              segments: p.segments.map((s) => {
                const nextVoice = voiceBySegId.get(s.id);
                return nextVoice ? { ...s, voice: nextVoice } : s;
              })
            };
          })
        );
      }

      const modeLabel = result.usedCalibration
        ? this.i18n.instant('studio.project.calibratedMode', { count: result.calibratedCount, total: result.totalVoices })
        : this.i18n.instant('studio.feedback.pitchEstimate');
      this.statusMessage.set(
        this.i18n.instant('studio.feedback.voiceMatchReady', { count: Object.keys(result.assignments).length, provider: result.providerGroup.toUpperCase(), mode: modeLabel })
      );
    } catch (err) {
      this.reportError(err, this.i18n.instant('studio.feedback.voiceMatchFailed', { error: '' }));
    }
  }

  addSegment(atTime?: number): void {
    const start = Math.round((atTime ?? this.currentTime()) * 10) / 10;
    const end = Math.min(this.duration(), Math.round((start + 4.5) * 10) / 10);
    const newSeg: SubtitleSegment = {
      id: `seg-${Date.now()}`,
      start,
      end: end > start ? end : start + 2,
      speaker: 'Konuşmacı 1',
      originalText: '',
      translatedText: '',
      voice: 'nova',
      status: 'draft'
    };

    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        return {
          ...p,
          updatedAt: 'Az önce',
          segments: [...p.segments, newSeg].sort((a, b) => a.start - b.start)
        };
      })
    );
    this.selectedSegmentId.set(newSeg.id);
    this.inspectorTab.set('segments');
  }

  deleteSegment(segmentId: string): void {
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        return {
          ...p,
          updatedAt: 'Az önce',
          segments: p.segments.filter((s) => s.id !== segmentId)
        };
      })
    );
    if (this.selectedSegmentId() === segmentId) {
      this.selectedSegmentId.set(this.activeProject().segments[0]?.id ?? null);
    }
  }

  // --- Real Studio Workflow Actions (Translate, Character Analysis, UVR & Dub) ---
  async runStudioAction(mode: 'translate' | 'analyze' | 'uvr' | 'dub'): Promise<void> {
    if (this.jobState().running) return;
    this.errorMessage.set('');

    const project = this.activeProject();
    if (mode === 'uvr') {
      const media = this.activeMedia();
      if (!media?.localFilePath) {
        const msg = this.i18n.instant('studio.feedback.uvrNeedsVideo');
        this.errorMessage.set(msg);
        this.statusMessage.set(msg);
        return;
      }

      this.jobState.set({
        projectId: project.id,
        running: true,
        label: this.i18n.instant('studio.feedback.uvrRunning'),
        progress: 5,
        paused: false
      });
      try {
        const studioSettings = await this.bridge.getStudioSettings();
        const recoverTails = studioSettings?.uvr.tailRecoveryMode === 'post_uvr' ||
          (studioSettings?.uvr.tailRecoveryMode === 'pre_uvr' && studioSettings.uvr.mode === 'selective');
        const uvrSegments = project.segments.map((segment) => recoverTails ? {
          ...segment,
          start: segment.rawStart ?? segment.start,
          end: segment.rawEnd ?? segment.end
        } : segment);
        const isSongSeg = (s: { speaker?: string; originalText?: string }) =>
          /^(?:op|ed|chorus|koro)$/i.test((s.speaker || '').trim()) || /[♪♫♩♬]/.test(s.originalText || '');
        const songRanges = uvrSegments
          .filter((s) => isSongSeg(s))
          .map((s) => ({ start: s.start, end: s.end }));
        const speechRanges = uvrSegments
          .filter((s) => !isKeepOriginalText(s.translatedText) && !isSongSeg(s))
          .map((s) => ({ start: s.start, end: s.end }));
        const res = await this.bridge.separateVocals({
          projectId: project.id,
          sourceFilePath: media.localFilePath,
          sourceLang: project.sourceLang,
          segments: uvrSegments.map(({ id, start, end, originalText, speaker }) => ({ id, start, end, originalText, speaker })),
          speechRanges,
          songRanges
        });
        const ts = Date.now();
        const instrumentalUrl = `${this.bridge.getMediaUrl(res.instrumentalPath)}&v=${ts}`;
        const vocalUrl = res.vocalPath ? `${this.bridge.getMediaUrl(res.vocalPath)}&v=${ts}` : undefined;
        this.patchMediaAsset(media.id, {
          instrumentalPath: res.instrumentalPath,
          backingVocalPath: res.backingVocalPath,
          cleanBackgroundPath: res.cleanBackgroundPath,
          instrumentalUrl,
          ...(res.vocalPath ? { vocalPath: res.vocalPath, vocalUrl } : {})
        });
        if (media.dubTrackUrl) {
          this.audioMixMode.set('mix');
        }
        const modeNote =
          res.selectiveMode && res.processedPct
            ? this.i18n.instant('studio.feedback.uvrSelective', { percent: res.processedPct })
            : '';
        const recovered = this.applySegmentTimingUpdates(project.id, res.segmentTimingUpdates ?? []);
        let alignedCount = recovered.snappedCount;
        let alignedSeconds = recovered.savedSilenceSec;
        const autoVocalSnap = studioSettings ? studioSettings.uvr.autoVocalSnap : true;
        if (autoVocalSnap && res.vocalPath && project.segments.length > 0) {
          this.jobState.set({
            projectId: project.id,
            running: true,
            label: this.i18n.instant('studio.feedback.uvrAligning'),
            progress: 96,
            paused: false
          });
          const snap = await this.snapSegmentsToVocal(res.vocalPath, {
            silent: true,
            protectedIds: new Set(res.segmentTimingUpdates?.map(({ id }) => id))
          });
          alignedCount += snap?.snappedCount ?? 0;
          alignedSeconds += snap?.savedSilenceSec ?? 0;
        }
        const snapNote = alignedCount > 0
          ? this.i18n.instant('studio.feedback.uvrAligned', { count: alignedCount, seconds: Math.round(alignedSeconds * 10) / 10 })
          : '';
        this.statusMessage.set(
          this.i18n.instant('studio.feedback.uvrReady', { mode: modeNote, alignment: snapNote })
        );
      } catch (err) {
        this.reportError(err, this.i18n.instant('studio.feedback.uvrFailed'));
      } finally {
        this.jobState.set({ running: false, label: '', progress: 0, paused: false });
      }
      return;
    }

    if (project.segments.length === 0) {
      const msg = this.i18n.instant('studio.feedback.subtitlesRequired');
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      return;
    }

    if (mode === 'analyze') {
      const targets = project.segments
        .map((s) => ({
          id: s.id,
          start: s.start,
          end: s.end,
          speaker: s.status === 'draft' && s.speaker === 'Konuşmacı 1' ? undefined : s.speaker,
          speakerReason: s.speakerReason,
          prosodyHint: s.prosodyHint,
          audioEmotion: s.audioEmotion,
          text: s.originalText.trim() || s.translatedText.trim(),
          originalText: s.originalText.trim(),
          translatedText: s.translatedText
        }))
        .filter((s) => s.text.length > 0);

      if (targets.length === 0) {
        const msg = this.i18n.instant('studio.feedback.noLinesToAnalyze');
        this.errorMessage.set(msg);
        this.statusMessage.set(msg);
        return;
      }

      this.jobState.set({
        projectId: project.id,
        running: true,
        label: this.i18n.instant('studio.feedback.analyzing'),
        progress: 5,
        paused: false
      });
      try {
        const results = await this.bridge.analyzeCharacters({
          projectId: project.id,
          projectName: project.name,
          sourceFilePath: this.activeMedia()?.localFilePath,
          seriesId: project.seriesId,
          episodeKey: project.episodeKey,
          segments: targets
        });
        this.applyAnalysisBatch(results);
        const uniqueSpeakers = new Set(results.map((r) => r.speaker)).size;
        this.statusMessage.set(
          this.i18n.instant('studio.feedback.analyzed', { characters: uniqueSpeakers, lines: results.length })
        );
      } catch (err) {
        this.reportError(err, this.i18n.instant('studio.feedback.analysisFailed'));
      } finally {
        this.jobState.set({ running: false, label: '', progress: 0, paused: false });
      }
      return;
    }

    if (mode === 'translate') {
      const pending = project.segments.filter(
        (s) => s.originalText.trim().length > 0 && s.translatedText.trim().length === 0
      );
      const targets = pending.length > 0 ? pending : project.segments;

      this.jobState.set({
        projectId: project.id,
        running: true,
        label: this.i18n.instant('studio.feedback.translating'),
        progress: 5,
        paused: false
      });
      try {
        const results = await this.bridge.translateSegments({
          projectId: project.id,
          projectName: project.name,
          sourceFilePath: this.activeMedia()?.localFilePath,
          seriesId: project.seriesId,
          episodeKey: project.episodeKey,
          segments: targets.map((s) => ({
            id: s.id,
            originalText: s.originalText,
            start: s.start,
            end: s.end,
            speaker: s.speaker || '',
            speakingStyle: s.speakingStyle || '',
            prosodyHint: s.prosodyHint,
            audioEmotion: s.audioEmotion
          })),
          sourceLang: project.sourceLang,
          targetLang: project.targetLang
        });

        this.applyTranslatedBatch(results);
        this.statusMessage.set(
          this.i18n.instant('studio.feedback.translated', { count: results.length, language: project.targetLang.toUpperCase() })
        );
      } catch (err) {
        this.reportError(err, this.i18n.instant('studio.feedback.translationFailed'));
      } finally {
        this.jobState.set({ running: false, label: '', progress: 0, paused: false });
      }
      return;
    }

    if (mode === 'dub') {
      const clusterById = new Map(this.activeVoiceVectorMap()?.points.map(({ segmentId, clusterId }) =>
        [segmentId, clusterId] as const
      ));
      const dubTargets = project.segments
        .map((s) => ({
          id: s.id,
          start: s.start,
          end: s.end,
          speaker: s.speaker || '',
          clusterId: clusterById.get(s.id),
          speakerReason: s.speakerReason,
          originalText: s.originalText,
          translatedText: (s.translatedText || s.originalText).trim(),
          voice: s.voice,
          speakingStyle: s.speakingStyle || '',
          prosodyHint: s.prosodyHint,
          audioEmotion: s.audioEmotion,
          forceInstructions: s.forceInstructions,
          volume: s.volume
        }));

      if (!dubTargets.some((s) => s.translatedText.length > 0 && !isKeepOriginalText(s.translatedText))) {
        const msg = this.i18n.instant('studio.feedback.noLinesToDub');
        this.errorMessage.set(msg);
        this.statusMessage.set(msg);
        return;
      }

      this.jobState.set({
        projectId: project.id,
        running: true,
        label: this.i18n.instant('studio.feedback.dubbing'),
        progress: 5,
        paused: false
      });
      try {
        const media = this.activeMedia();
        const res = await this.bridge.synthesizeDub({
          existingDubTrackPath: media?.dubTrackPath,
          projectId: project.id,
          seriesId: project.seriesId,
          projectName: project.name,
          targetLang: project.targetLang,
          sourceFilePath: media?.localFilePath,
          vocalPath: media?.vocalPath,
          instrumentalPath: media?.instrumentalPath,
          duration: this.duration(),
          segments: dubTargets
        });

        const dubbedSet = new Set(res.synthesizedIds);
        const fitMap = res.fitBySegmentId || {};
        const dubUpdates = new Map(res.segmentUpdates?.map((update) => [update.id, update]));
        const activeId = project.id;
        this.projects.update((list) =>
          list.map((p) => {
            if (p.id !== activeId) return p;
            return {
              ...p,
              updatedAt: 'Az önce',
              segments: p.segments.map((s) => {
                const update = dubUpdates.get(s.id);
                const segment = update ? { ...s, ...update } : s;
                return dubbedSet.has(s.id)
                  ? { ...segment, status: 'dubbed', ...(fitMap[s.id] ? { dubFit: fitMap[s.id] } : {}) }
                  : segment;
              })
            };
          })
        );

        if (media) {
          const dubTrackUrl = `${this.bridge.getMediaUrl(res.dubTrackPath)}&v=${Date.now()}`;
          this.patchMediaAsset(media.id, {
            dubTrackPath: res.dubTrackPath,
            dubTrackUrl
          });
        }

        if (this.audioMixMode() === 'original') {
          this.audioMixMode.set('mix');
        }
        const groupInfo =
          res.groupCount && res.groupCount < res.synthesizedIds.length
            ? this.i18n.instant('studio.feedback.dubGroups', { lines: res.synthesizedIds.length, count: res.groupCount })
            : this.i18n.instant('studio.feedback.dubSegments', { count: res.synthesizedIds.length });
        const bgInfo =
          res.backgroundDuckCount && res.backgroundDuckCount > 0
            ? this.i18n.instant('studio.feedback.dubDucked', { count: res.backgroundDuckCount })
            : '';
        this.statusMessage.set(this.i18n.instant('studio.feedback.dubReady', { groups: groupInfo, background: bgInfo }));
      } catch (err) {
        this.reportError(err, this.i18n.instant('studio.feedback.dubFailed'));
      } finally {
        this.jobState.set({ running: false, label: '', progress: 0 });
      }
    }
  }

  /**
   * Partial / Surgical Dub:
   * Dubs ONLY the selected segment(s) and splices them into the existing dub track
   * without re-dubbing the entire video.
   */
  async synthesizePartialDub(
    targetSegmentIds: string[],
    options?: { forceRegenerate?: boolean; seekToFirst?: boolean }
  ): Promise<void> {
    const project = this.activeProject();
    if (!project || targetSegmentIds.length === 0) return;

    if (this.jobState().running) {
      this.statusMessage.set(this.i18n.instant('studio.feedback.busy'));
      return;
    }

    const idSet = new Set(targetSegmentIds);
    const validTargets = project.segments.filter(
      (s) =>
        idSet.has(s.id) &&
        s.translatedText.trim().length > 0 &&
        !isKeepOriginalText(s.translatedText)
    );
    if (validTargets.length === 0) {
      this.errorMessage.set(this.i18n.instant('studio.feedback.invalidDubLine'));
      return;
    }

    this.errorMessage.set('');
    this.partialDubbingSegmentIds.set(new Set(validTargets.map((s) => s.id)));
    const label =
      validTargets.length === 1
        ? this.i18n.instant('studio.feedback.dubbingOne', { speaker: validTargets[0].speaker || this.i18n.instant('inspector.speaker') })
        : this.i18n.instant('studio.feedback.dubbingSelected', { count: validTargets.length });

    this.jobState.set({
      projectId: project.id,
      running: true,
      label,
      progress: 10,
      paused: false
    });

    try {
      const media = this.activeMedia();
      const res = await this.bridge.synthesizePartialDub({
        projectId: project.id,
        seriesId: project.seriesId,
        projectName: project.name,
        targetLang: project.targetLang,
        sourceFilePath: media?.localFilePath,
        existingDubTrackPath: media?.dubTrackPath,
        targetSegmentIds: validTargets.map((s) => s.id),
        forceRegenerate: options?.forceRegenerate !== false,
        duration: this.duration(),
        segments: project.segments
          .map((s) => ({
            id: s.id,
            start: s.start,
            end: s.end,
            speaker: s.speaker,
            speakerReason: s.speakerReason,
            originalText: s.originalText,
            translatedText: s.translatedText,
            voice: s.voice,
            speakingStyle: s.speakingStyle,
            prosodyHint: s.prosodyHint,
            audioEmotion: s.audioEmotion,
            forceInstructions: s.forceInstructions,
            volume: s.volume
          }))
      });

      const dubbedSet = new Set(res.synthesizedIds);
      const fitMap = res.fitBySegmentId || {};
      const activeId = project.id;
      this.projects.update((list) =>
        list.map((p) => {
          if (p.id !== activeId) return p;
          return {
            ...p,
            updatedAt: 'Az önce',
            segments: p.segments.map((s) =>
              dubbedSet.has(s.id)
                ? { ...s, status: 'dubbed', ...(fitMap[s.id] ? { dubFit: fitMap[s.id] } : {}) }
                : s
            )
          };
        })
      );

      if (media) {
        const dubTrackUrl = `${this.bridge.getMediaUrl(res.dubTrackPath)}&v=${Date.now()}`;
        this.patchMediaAsset(media.id, {
          dubTrackPath: res.dubTrackPath,
          dubTrackUrl
        });
      }

      if (this.audioMixMode() === 'original') {
        this.audioMixMode.set('mix');
      }

      if (options?.seekToFirst !== false && validTargets.length > 0) {
        const first = [...validTargets].sort((a, b) => a.start - b.start)[0];
        this.seek(Math.max(0, first.start - 0.15));
      }

      this.statusMessage.set(
        res.patchedExisting
          ? this.i18n.instant('studio.feedback.redubPatched', { count: res.synthesizedIds.length })
          : this.i18n.instant('studio.feedback.partialDubReady', { count: res.synthesizedIds.length })
      );
    } catch (err) {
      this.reportError(err, this.i18n.instant('studio.feedback.partialDubFailed'));
    } finally {
      this.partialDubbingSegmentIds.set(new Set());
      this.jobState.set({ running: false, label: '', progress: 0 });
    }
  }

  async synthesizeSpeakerDub(speaker: string): Promise<void> {
    const trimmed = (speaker || '').trim().toLowerCase();
    if (!trimmed) return;
    const ids = this.activeProject()
      .segments.filter(
        (s) =>
          (s.speaker || '').trim().toLowerCase() === trimmed &&
          s.translatedText.trim().length > 0 &&
          !isKeepOriginalText(s.translatedText)
      )
      .map((s) => s.id);
    if (ids.length === 0) return;
    await this.synthesizePartialDub(ids, { forceRegenerate: true, seekToFirst: true });
  }

  async shortenClippedSegments(redubAfter = false): Promise<void> {
    if (this.jobState().running) return;
    const project = this.activeProject();
    const clipped = project.segments.filter(
      (s) =>
        s.dubFit?.status === 'clipped' &&
        s.translatedText.trim().length > 0 &&
        !isKeepOriginalText(s.translatedText)
    );
    if (clipped.length === 0) {
      this.statusMessage.set(this.i18n.instant('studio.feedback.noClippedLines'));
      return;
    }

    this.errorMessage.set('');
    this.jobState.set({
      projectId: project.id,
      running: true,
      label: this.i18n.instant('studio.feedback.shortening', { count: clipped.length }),
      progress: 5,
      paused: false
    });

    let updatedIds: string[] = [];
    try {
      const shortened = await this.bridge.shortenClippedSegments({
        projectId: project.id,
        projectName: project.name,
        targetLang: project.targetLang,
        segments: clipped.map((s) => ({
          id: s.id,
          start: s.start,
          end: s.end,
          originalText: s.originalText,
          translatedText: s.translatedText,
          speaker: s.speaker,
          trimmedSec: s.dubFit?.trimmedSec,
          tempo: s.dubFit?.tempo
        }))
      });

      const byId = new Map(shortened.map((r) => [r.id, r.translatedText]));
      updatedIds = shortened.map((r) => r.id);
      const activeId = project.id;
      if (byId.size > 0) {
        this.projects.update((list) =>
          list.map((p) => {
            if (p.id !== activeId) return p;
            return {
              ...p,
              updatedAt: 'Az önce',
              segments: p.segments.map((s) =>
                byId.has(s.id)
                  ? { ...s, translatedText: byId.get(s.id)!, status: 'translated' as const }
                  : s
              )
            };
          })
        );
      }
      this.statusMessage.set(this.i18n.instant('studio.feedback.shortened', { count: byId.size }));
    } catch (err) {
      this.reportError(err, this.i18n.instant('studio.feedback.shorteningFailed'));
    } finally {
      this.jobState.set({ running: false, label: '', progress: 0 });
    }

    if (redubAfter && updatedIds.length > 0) {
      await this.synthesizePartialDub(updatedIds, { forceRegenerate: true, seekToFirst: true });
    }
  }

  readonly hasSnappedRawTimings = computed(() =>
    this.activeProject().segments.some(
      (s) => typeof s.rawStart === 'number' && typeof s.rawEnd === 'number'
    )
  );

  private applySegmentTimingUpdates(
    projectId: string,
    updates: ReadonlyArray<{ id: string; start: number; end: number }>
  ): { snappedCount: number; savedSilenceSec: number } {
    if (!updates.length) return { snappedCount: 0, savedSilenceSec: 0 };
    const byId = new Map(updates.map((update) => [update.id, update]));
    let snappedCount = 0;
    let savedSilenceSec = 0;
    this.projects.update((list) => list.map((project) => project.id !== projectId ? project : {
      ...project,
      updatedAt: 'Az önce',
      segments: project.segments.map((segment) => {
        const update = byId.get(segment.id);
        if (!update || (update.start === segment.start && update.end === segment.end)) return segment;
        snappedCount++;
        savedSilenceSec += Math.max(0, (segment.end - segment.start) - (update.end - update.start));
        return {
          ...segment,
          rawStart: segment.rawStart ?? segment.start,
          rawEnd: segment.rawEnd ?? segment.end,
          start: update.start,
          end: update.end
        };
      })
    }));
    return { snappedCount, savedSilenceSec };
  }

  async snapSegmentsToVocal(
    explicitVocalPath?: string,
    options?: { silent?: boolean; protectedIds?: ReadonlySet<string> }
  ): Promise<{ snappedCount: number; savedSilenceSec: number } | null> {
    const project = this.activeProject();
    if (project.segments.length === 0) return null;
    const media = this.activeMedia();
    const vocalPath = explicitVocalPath || media?.vocalPath;
    try {
      const res = await this.bridge.snapSegmentsToVocal({
        projectId: project.id,
        vocalPath,
        sourceFilePath: media?.localFilePath,
        segments: project.segments.map((s) => ({
          id: s.id,
          start: s.start,
          end: s.end,
          originalText: s.originalText,
          translatedText: s.translatedText
        }))
      });
      const updates = res.updates.filter(({ id }) => !options?.protectedIds?.has(id));
      const { snappedCount, savedSilenceSec } = this.applySegmentTimingUpdates(project.id, updates);
      const roundedSeconds = Math.round(savedSilenceSec * 10) / 10;
      if (!options?.silent) {
        this.statusMessage.set(
          snappedCount > 0
            ? this.i18n.instant('studio.feedback.aligned', { count: snappedCount, track: res.usedVocalTrack ? this.i18n.instant('studio.feedback.uvrVocal') : this.i18n.instant('studio.feedback.audio'), seconds: roundedSeconds })
            : this.i18n.instant('studio.feedback.alreadyAligned')
        );
      }
      return { snappedCount, savedSilenceSec: roundedSeconds };
    } catch (err) {
      if (!options?.silent) {
        this.reportError(err, this.i18n.instant('studio.feedback.alignFailed'));
      }
      return null;
    }
  }

  restoreRawSubtitleTimings(): void {
    const pid = this.activeProject().id;
    let restored = 0;
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== pid) return p;
        return {
          ...p,
          updatedAt: 'Az önce',
          segments: p.segments.map((seg) => {
            if (typeof seg.rawStart !== 'number' || typeof seg.rawEnd !== 'number') return seg;
            restored++;
            const { rawStart, rawEnd, ...rest } = seg;
            return { ...rest, start: rawStart, end: rawEnd };
          })
        };
      })
    );
    if (restored > 0) {
      this.statusMessage.set(this.i18n.instant('studio.feedback.timingsRestored', { count: restored }));
    }
  }

  setActiveProjectSeries(seriesId: string | null): void {
    const id = this.activeProjectId();
    const clean = seriesId?.trim() || undefined;
    this.projects.update((list) =>
      list.map((p) => (p.id === id ? { ...p, seriesId: clean, episodeKey: undefined, updatedAt: 'Az önce' } : p))
    );
    void this.bridge.seriesClearCachedEpisodeContext(id)
      .catch((error) => this.reportError(error, 'Önceki bölüm bağlamı temizlenemedi.'));
  }

  setActiveProjectEpisodeKey(episodeKey: string | null): void {
    const id = this.activeProjectId();
    const clean = episodeKey?.trim() || undefined;
    this.projects.update((list) =>
      list.map((p) => (p.id === id ? { ...p, episodeKey: clean, updatedAt: 'Az önce' } : p))
    );
    void this.bridge.seriesClearCachedEpisodeContext(id);
  }

  toggleKeepOriginalAudio(segmentId: string): void {
    const seg = this.activeProject().segments.find((s) => s.id === segmentId);
    if (!seg) return;
    if (isKeepOriginalText(seg.translatedText)) {
      this.updateSegment(segmentId, { translatedText: '', status: 'draft' });
    } else {
      this.updateSegment(segmentId, { translatedText: KEEP_ORIGINAL_MARKER, status: 'translated' });
    }
  }

  async exportDubbedVideo(): Promise<void> {
    if (this.jobState().running) return;
    this.errorMessage.set('');

    const media = this.activeMedia();
    if (!media?.localFilePath) {
      const msg = this.i18n.instant('studio.feedback.exportNeedsVideo');
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      return;
    }

    const mode = this.audioMixMode();
    if (mode === 'instrumental' && !media.instrumentalPath) {
      const msg = this.i18n.instant('studio.feedback.exportNeedsInstrumental');
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      return;
    }

    if (mode === 'vocal' && !media.vocalPath) {
      const msg = this.i18n.instant('studio.feedback.exportNeedsVocals');
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      return;
    }

    if (mode !== 'original' && mode !== 'instrumental' && mode !== 'vocal' && !media.dubTrackPath) {
      const msg = this.i18n.instant('studio.feedback.exportNeedsDub');
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      return;
    }

    this.jobState.set({ projectId: this.activeProjectId(), running: true, label: this.i18n.instant('studio.feedback.exportingVideo'), progress: 5 });
    try {
      const outPath = await this.bridge.exportDubbedVideo({
        projectId: this.activeProject().id,
        sourceFilePath: media.localFilePath,
        dubTrackPath: media.dubTrackPath || '',
        instrumentalPath: media.instrumentalPath,
        vocalPath: media.vocalPath,
        mixMode: this.audioMixMode(),
        defaultFileName: this.activeProject().name
      });

      if (outPath) {
        this.statusMessage.set(this.i18n.instant('studio.feedback.videoSaved', { path: outPath }));
      } else {
        this.statusMessage.set(this.i18n.instant('studio.feedback.videoCancelled'));
      }
    } catch (err) {
      this.reportError(err, this.i18n.instant('studio.feedback.videoFailed'));
    } finally {
      this.jobState.set({ running: false, label: '', progress: 0 });
    }
  }

  async exportSrt(which: 'translated' | 'original' = 'translated'): Promise<void> {
    const project = this.activeProject();
    if (project.segments.length === 0) {
      this.statusMessage.set(this.i18n.instant('studio.feedback.nothingToExport'));
      return;
    }

    const lines = project.segments.map((seg, index) => {
      const translated = which === 'translated'
        ? seg.translatedText.split(/\r?\n/).map(stripInlineAudioTags).filter(Boolean).join('\n')
        : '';
      const text = translated || seg.originalText;
      return `${index + 1}\n${formatSrtTimestamp(seg.start)} --> ${formatSrtTimestamp(seg.end)}\n${text}\n`;
    });
    const content = lines.join('\n');
    const baseName = `${project.name.toLowerCase().replace(/[^a-z0-9]+/gi, '_')}_${which}`;

    if (this.bridge.isElectron) {
      try {
        const savedPath = await this.bridge.exportSrtFile({
          projectId: project.id,
          content,
          defaultFileName: baseName
        });
        if (savedPath) {
          this.statusMessage.set(this.i18n.instant('studio.feedback.srtSaved', { path: savedPath }));
        } else {
          this.statusMessage.set(this.i18n.instant('studio.feedback.srtCancelled'));
        }
      } catch (err) {
        this.reportError(err, this.i18n.instant('studio.feedback.srtSaveFailed'));
      }
      return;
    }

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${baseName}.srt`;
    a.click();
    URL.revokeObjectURL(url);
    this.statusMessage.set(this.i18n.instant('studio.feedback.srtExported'));
  }

  private parseSrtFallback(raw: string): SubtitleSegment[] {
    const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];
    const blocks = normalized.split(/\n{2,}/);
    const segments: SubtitleSegment[] = [];

    for (const block of blocks) {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx === -1) continue;
      const match = lines[timeIdx].match(
        /(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})/
      );
      if (!match) continue;

      const toSec = (ts: string) => {
        const [hms, msStr] = ts.replace('.', ',').split(',');
        const [h, m, s] = hms.split(':').map(Number);
        return h * 3600 + m * 60 + s + Number((msStr || '0').padEnd(3, '0').slice(0, 3)) / 1000;
      };

      const start = toSec(match[1]);
      const end = toSec(match[2]);
      const text = lines.slice(timeIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
      if (!text) continue;

      segments.push({
        id: `seg-${segments.length + 1}-${Date.now()}`,
        start: Math.round(start * 100) / 100,
        end: Math.round(Math.max(end, start + 0.4) * 100) / 100,
        speaker: 'Konuşmacı 1',
        originalText: text,
        translatedText: '',
        voice: 'nova',
        status: 'draft'
      });
    }
    return segments;
  }
}
