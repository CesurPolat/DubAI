import { Injectable, NgZone, computed, inject, signal } from '@angular/core';
import {
  AudioMixMode,
  InspectorTab,
  MediaAsset,
  PipelineJobState,
  StudioProject,
  SubtitleOverlayMode,
  SubtitleSegment,
  TrackState,
  formatSrtTimestamp
} from '../models/workspace.models';
import { ElectronBridgeService } from './electron-bridge.service';
import { Content } from '../../../../electron/DTOs/content';

const INITIAL_PROJECTS: StudioProject[] = [
  {
    id: 'proj-main',
    name: 'Yeni MKV Dublaj Projesi',
    sourceLang: 'en',
    targetLang: 'tr',
    updatedAt: 'Hazır',
    activeMediaId: null,
    mediaAssets: [],
    segments: []
  }
];

@Injectable({
  providedIn: 'root'
})
export class WorkspaceStoreService {
  private bridge = inject(ElectronBridgeService);
  private zone = inject(NgZone);

  // Projects & Selection
  readonly projects = signal<StudioProject[]>(INITIAL_PROJECTS);
  readonly activeProjectId = signal<string>(INITIAL_PROJECTS[0].id);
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
  readonly subtitleOverlayMode = signal<SubtitleOverlayMode>('both');

  // Timeline State
  readonly timelineZoom = signal<number>(1);
  readonly tracks = signal<TrackState[]>([
    { id: 'video', label: 'Video', code: 'V1', muted: false, solo: false, locked: false },
    { id: 'originalAudio', label: 'Orijinal Ses', code: 'A1', muted: false, solo: false, locked: false },
    { id: 'dubAudio', label: 'Dublaj Sesi', code: 'A2', muted: false, solo: false, locked: false },
    { id: 'subtitles', label: 'Altyazı', code: 'T1', muted: false, solo: false, locked: false }
  ]);

  // Background AI / FFmpeg Job indicator
  readonly jobState = signal<PipelineJobState>({
    running: false,
    label: '',
    progress: 0
  });

  // Toast / Status & Error message
  readonly statusMessage = signal<string>('Başlamak için bir MKV dosyasını pencereye sürükleyip bırakın.');
  readonly errorMessage = signal<string>('');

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

  constructor() {
    this.bridge.onPipelineProgress((evt) => {
      this.zone.run(() => {
        this.jobState.set({
          running: evt.progress < 100,
          label: evt.label,
          progress: evt.progress
        });
      });
    });
  }

  clearError(): void {
    this.errorMessage.set('');
  }

  // --- Project actions ---
  selectProject(projectId: string): void {
    this.pause();
    this.activeProjectId.set(projectId);
    const proj = this.projects().find((p) => p.id === projectId);
    this.currentTime.set(0);
    this.selectedSegmentId.set(proj?.segments[0]?.id ?? null);
    this.statusMessage.set(`Proje açıldı: ${proj?.name ?? ''}`);
  }

  createProject(name: string): void {
    const trimmed = name.trim() || `Yeni Proje ${this.projects().length + 1}`;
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
    const selected = await this.bridge.selectMediaFile();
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
        this.statusMessage.set(`${segs.length} altyazı segmenti yüklendi.`);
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
    this.jobState.set({ running: true, label: 'Medya dosyası analiz ediliyor...', progress: 10 });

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
          `${probe.fileName} yüklendi — ${this.activeProject().segments.length} gömülü altyazı segmenti çıkarıldı.`
        );
      } else if (probe.subtitleTracks.length > 0) {
        this.statusMessage.set(
          `${probe.fileName} yüklendi. Gömülü altyazılar görüntü tabanlı (PGS/VobSub) olduğu için harici .srt yükleyebilirsiniz.`
        );
      } else {
        this.statusMessage.set(
          `${probe.fileName} yüklendi. Gömülü altyazı bulunamadı — harici .srt sürükleyip bırakabilirsiniz.`
        );
      }

      return this.activeMedia();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Medya dosyası işlenemedi.';
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      this.jobState.set({ running: false, label: '', progress: 0 });
      throw err;
    }
  }

  async selectSubtitleTrack(streamIndex: number): Promise<void> {
    const media = this.activeMedia();
    if (!media?.localFilePath) return;

    this.errorMessage.set('');
    this.jobState.set({ running: true, label: 'Altyazı kanalı çıkarılıyor...', progress: 25 });
    try {
      const segments = await this.bridge.extractSubtitleTrack(media.localFilePath, streamIndex);
      this.replaceActiveSegments(segments);
      this.patchMediaAsset(media.id, { activeSubtitleTrackIndex: streamIndex });
      this.statusMessage.set(`Altyazı kanalı yüklendi (${segments.length} segment).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Altyazı kanalı çıkarılamadı.';
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
    } finally {
      this.jobState.set({ running: false, label: '', progress: 0 });
    }
  }

  async importExternalSrt(filePath?: string): Promise<void> {
    this.errorMessage.set('');
    try {
      const segments = await this.bridge.importSrtFile(filePath);
      if (!segments) return;
      this.replaceActiveSegments(segments);
      this.statusMessage.set(`Harici SRT yüklendi (${segments.length} segment).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'SRT dosyası okunamadı.';
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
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
    this.statusMessage.set(`Medya eklendi: ${asset.title}`);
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
      list.map((t) => (t.id === trackId ? { ...t, [flag]: !t[flag] } : t))
    );
  }

  adjustZoom(delta: number): void {
    this.timelineZoom.update((z) => Math.max(0.5, Math.min(3, Math.round((z + delta) * 10) / 10)));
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

  updateSegment(segmentId: string, patch: Partial<SubtitleSegment>): void {
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;
        const segments = p.segments
          .map((s) => (s.id === segmentId ? { ...s, ...patch } : s))
          .sort((a, b) => a.start - b.start);
        return { ...p, segments, updatedAt: 'Az önce' };
      })
    );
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

  // --- Real Studio Workflow Actions (Translate & Dub) ---
  async runStudioAction(mode: 'translate' | 'dub'): Promise<void> {
    if (this.jobState().running) return;
    this.errorMessage.set('');

    const project = this.activeProject();
    if (project.segments.length === 0) {
      const msg = 'Önce altyazı içeren bir MKV dosyası veya harici .srt dosyası ekleyin.';
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      return;
    }

    if (mode === 'translate') {
      this.jobState.set({ running: true, label: 'Altyazılar çevriliyor...', progress: 5 });
      try {
        const results = await this.bridge.translateSegments({
          segments: project.segments.map((s) => ({
            id: s.id,
            originalText: s.originalText,
            start: s.start,
            end: s.end
          })),
          sourceLang: project.sourceLang,
          targetLang: project.targetLang
        });

        const byId = new Map(results.map((r) => [r.id, r.translatedText]));
        const activeId = project.id;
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
        this.statusMessage.set(`${results.length} segment ${project.targetLang.toUpperCase()} diline çevrildi.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Çeviri sırasında hata oluştu.';
        this.errorMessage.set(msg);
        this.statusMessage.set(msg);
      } finally {
        this.jobState.set({ running: false, label: '', progress: 0 });
      }
      return;
    }

    if (mode === 'dub') {
      const translatedSegments = project.segments.filter((s) => s.translatedText.trim().length > 0);
      if (translatedSegments.length === 0) {
        const msg = 'Dublaj üretmek için önce "Çevir" adımını çalıştırın.';
        this.errorMessage.set(msg);
        this.statusMessage.set(msg);
        return;
      }

      this.jobState.set({ running: true, label: 'Dublaj sesleri sentezleniyor...', progress: 5 });
      try {
        const res = await this.bridge.synthesizeDub({
          projectId: project.id,
          duration: this.duration(),
          segments: translatedSegments.map((s) => ({
            id: s.id,
            start: s.start,
            end: s.end,
            translatedText: s.translatedText,
            voice: s.voice
          }))
        });

        const dubbedSet = new Set(res.synthesizedIds);
        const activeId = project.id;
        this.projects.update((list) =>
          list.map((p) => {
            if (p.id !== activeId) return p;
            return {
              ...p,
              updatedAt: 'Az önce',
              segments: p.segments.map((s) =>
                dubbedSet.has(s.id) ? { ...s, status: 'dubbed' } : s
              )
            };
          })
        );

        const media = this.activeMedia();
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
        this.statusMessage.set(`Dublaj kanalı hazır (${res.synthesizedIds.length} segment sentezlendi).`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Dublaj üretimi sırasında hata oluştu.';
        this.errorMessage.set(msg);
        this.statusMessage.set(msg);
      } finally {
        this.jobState.set({ running: false, label: '', progress: 0 });
      }
    }
  }

  async exportDubbedVideo(): Promise<void> {
    if (this.jobState().running) return;
    this.errorMessage.set('');

    const media = this.activeMedia();
    if (!media?.localFilePath) {
      const msg = 'Dışa aktarmak için önce yerel bir video (MKV/MP4) yükleyin.';
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      return;
    }

    if (this.audioMixMode() !== 'original' && !media.dubTrackPath) {
      const msg = 'Dublajlı dışa aktarım için önce "Dublaj Üret" adımını çalıştırın.';
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
      return;
    }

    this.jobState.set({ running: true, label: 'Dublajlı video dışa aktarılıyor...', progress: 5 });
    try {
      const outPath = await this.bridge.exportDubbedVideo({
        projectId: this.activeProject().id,
        sourceFilePath: media.localFilePath,
        dubTrackPath: media.dubTrackPath || '',
        mixMode: this.audioMixMode(),
        defaultFileName: this.activeProject().name
      });

      if (outPath) {
        this.statusMessage.set(`Video kaydedildi: ${outPath}`);
      } else {
        this.statusMessage.set('Video dışa aktarma iptal edildi.');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Video dışa aktarılamadı.';
      this.errorMessage.set(msg);
      this.statusMessage.set(msg);
    } finally {
      this.jobState.set({ running: false, label: '', progress: 0 });
    }
  }

  exportSrt(which: 'translated' | 'original' = 'translated'): void {
    const project = this.activeProject();
    if (project.segments.length === 0) {
      this.statusMessage.set('Dışa aktarılacak altyazı segmenti yok.');
      return;
    }

    const lines = project.segments.map((seg, index) => {
      const text = which === 'translated' ? (seg.translatedText || seg.originalText) : seg.originalText;
      return `${index + 1}\n${formatSrtTimestamp(seg.start)} --> ${formatSrtTimestamp(seg.end)}\n${text}\n`;
    });

    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.name.toLowerCase().replace(/[^a-z0-9]+/gi, '_')}_${which}.srt`;
    a.click();
    URL.revokeObjectURL(url);
    this.statusMessage.set('SRT altyazı dosyası dışa aktarıldı.');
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
