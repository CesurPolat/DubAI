import { Injectable, computed, inject, signal } from '@angular/core';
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
    id: 'proj-showcase',
    name: 'DubAI Tanıtım — Türkçe Dublaj',
    sourceLang: 'en',
    targetLang: 'tr',
    updatedAt: 'Bugün, 13:30',
    activeMediaId: 'media-demo-1',
    mediaAssets: [
      {
        id: 'media-demo-1',
        title: 'Keynote_Product_Launch_1080p.mp4',
        sourceType: 'demo',
        sourcePathOrUrl: 'demo://Keynote_Product_Launch_1080p.mp4',
        duration: 45,
        resolution: '1920×1080',
        uploader: 'DubAI Studio Örnek',
        formatLabel: 'MP4 • H.264',
        addedAt: 'Bugün'
      }
    ],
    segments: [
      {
        id: 'seg-1',
        start: 0.5,
        end: 6.2,
        speaker: 'Konuşmacı 1',
        originalText: 'Welcome to the next generation of desktop AI dubbing workflows.',
        translatedText: 'Yeni nesil masaüstü yapay zekâ dublaj çalışma ortamına hoş geldiniz.',
        voice: 'nova',
        status: 'dubbed'
      },
      {
        id: 'seg-2',
        start: 6.8,
        end: 13.5,
        speaker: 'Konuşmacı 1',
        originalText: 'Instead of dropping a file and hoping for the best, you stay in full control.',
        translatedText: 'Dosyayı bırakıp şansa güvenmek yerine her aşamada tam kontrol sizde.',
        voice: 'nova',
        status: 'dubbed'
      },
      {
        id: 'seg-3',
        start: 14.2,
        end: 21.0,
        speaker: 'Konuşmacı 2',
        originalText: 'Inspect every timecode, refine translations, and match voices per speaker.',
        translatedText: 'Her zaman kodunu inceleyin, çevirileri rafine edin ve konuşmacıya özel ses atayın.',
        voice: 'onyx',
        status: 'translated'
      },
      {
        id: 'seg-4',
        start: 22.0,
        end: 29.4,
        speaker: 'Konuşmacı 1',
        originalText: 'Preview original audio alongside the dubbed track directly on the timeline.',
        translatedText: 'Orijinal sesi dublaj kanalıyla yan yana, doğrudan zaman çizelgesi üzerinde önizleyin.',
        voice: 'nova',
        status: 'translated'
      },
      {
        id: 'seg-5',
        start: 30.2,
        end: 37.8,
        speaker: 'Konuşmacı 2',
        originalText: 'When everything feels natural, export clean SRT subtitles or your final mix.',
        translatedText: 'Her şey doğal hissettirdiğinde temiz SRT altyazınızı veya son miksinizi dışa aktarın.',
        voice: 'onyx',
        status: 'draft'
      },
      {
        id: 'seg-6',
        start: 38.6,
        end: 44.0,
        speaker: 'Konuşmacı 1',
        originalText: 'Let us start creating something remarkable together.',
        translatedText: 'Hadi birlikte harika bir iş çıkarmaya başlayalım.',
        voice: 'nova',
        status: 'draft'
      }
    ]
  },
  {
    id: 'proj-podcast',
    name: 'Tech Podcast — Bölüm 12',
    sourceLang: 'en',
    targetLang: 'tr',
    updatedAt: 'Dün',
    activeMediaId: 'media-demo-2',
    mediaAssets: [
      {
        id: 'media-demo-2',
        title: 'Episode_12_Audio_Master.wav',
        sourceType: 'demo',
        sourcePathOrUrl: 'demo://Episode_12_Audio_Master.wav',
        duration: 60,
        resolution: 'Audio • 48kHz',
        uploader: 'Podcast Master',
        formatLabel: 'WAV • PCM',
        addedAt: 'Dün'
      }
    ],
    segments: [
      {
        id: 'p-seg-1',
        start: 1.0,
        end: 8.5,
        speaker: 'Sunucu',
        originalText: 'Today we are talking about local-first creative tools and why speed matters.',
        translatedText: 'Bugün yerel çalışan kreatif araçları ve hızın neden önemli olduğunu konuşuyoruz.',
        voice: 'echo',
        status: 'translated'
      },
      {
        id: 'p-seg-2',
        start: 9.2,
        end: 17.0,
        speaker: 'Konuk',
        originalText: 'A great workspace lets you iterate in seconds without leaving your flow.',
        translatedText: 'İyi bir çalışma ortamı akışınızdan kopmadan saniyeler içinde yineleme yapmanızı sağlar.',
        voice: 'alloy',
        status: 'draft'
      }
    ]
  }
];

@Injectable({
  providedIn: 'root'
})
export class WorkspaceStoreService {
  private bridge = inject(ElectronBridgeService);

  // Projects & Selection
  readonly projects = signal<StudioProject[]>(INITIAL_PROJECTS);
  readonly activeProjectId = signal<string>(INITIAL_PROJECTS[0].id);
  readonly selectedSegmentId = signal<string | null>(INITIAL_PROJECTS[0].segments[0].id);

  // Layout & Inspector UI State
  readonly leftPanelCollapsed = signal<boolean>(false);
  readonly rightPanelCollapsed = signal<boolean>(false);
  readonly inspectorTab = signal<InspectorTab>('segments');
  readonly importModalOpen = signal<boolean>(false);

  // Playback & Preview State
  readonly currentTime = signal<number>(1.2);
  readonly isPlaying = signal<boolean>(false);
  readonly playbackRate = signal<number>(1);
  readonly audioMixMode = signal<AudioMixMode>('mix');
  readonly subtitleOverlayMode = signal<SubtitleOverlayMode>('both');

  // Timeline State
  readonly timelineZoom = signal<number>(1);
  readonly tracks = signal<TrackState[]>([
    { id: 'video', label: 'Video', code: 'V1', muted: false, solo: false, locked: false },
    { id: 'originalAudio', label: 'Orijinal Ses', code: 'A1', muted: false, solo: false, locked: false },
    { id: 'dubAudio', label: 'Dublaj Sesi', code: 'A2', muted: false, solo: false, locked: false },
    { id: 'subtitles', label: 'Altyazı', code: 'T1', muted: false, solo: false, locked: false }
  ]);

  // Background AI Job indicator
  readonly jobState = signal<PipelineJobState>({
    running: false,
    label: '',
    progress: 0
  });

  // Toast / Status message
  readonly statusMessage = signal<string>('Stüdyo hazır');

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
    this.importModalOpen.set(true);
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

    const asset: MediaAsset = {
      id: `media-${Date.now()}`,
      title: selected.name,
      sourceType: 'local',
      sourcePathOrUrl: selected.path,
      duration: 90,
      resolution: ['mp3', 'wav', 'm4a', 'ogg'].includes(selected.ext) ? 'Audio' : 'Local Video',
      uploader: 'Yerel Disk',
      formatLabel: selected.ext.toUpperCase(),
      fileSizeBytes: selected.size,
      addedAt: 'Az önce'
    };

    this.attachMediaToActiveProject(asset);
    return asset;
  }

  importDroppedFile(file: File): MediaAsset {
    const ext = file.name.split('.').pop()?.toLowerCase() || 'media';
    const isAudio = file.type.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg'].includes(ext);
    const objectUrl = URL.createObjectURL(file);

    const asset: MediaAsset = {
      id: `media-${Date.now()}`,
      title: file.name,
      sourceType: 'local',
      sourcePathOrUrl: (file as unknown as { path?: string }).path || file.name,
      objectUrl,
      duration: 60,
      resolution: isAudio ? 'Audio' : 'Video',
      uploader: 'Sürükle-Bırak',
      formatLabel: ext.toUpperCase(),
      fileSizeBytes: file.size,
      addedAt: 'Az önce'
    };

    this.attachMediaToActiveProject(asset);
    return asset;
  }

  updateActiveMediaDuration(duration: number): void {
    if (!Number.isFinite(duration) || duration <= 0) return;
    const activeProjId = this.activeProjectId();
    const activeMediaId = this.activeMedia()?.id;
    if (!activeMediaId) return;

    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeProjId) return p;
        return {
          ...p,
          mediaAssets: p.mediaAssets.map((m) =>
            m.id === activeMediaId ? { ...m, duration: Math.round(duration * 10) / 10 } : m
          )
        };
      })
    );
  }

  private attachMediaToActiveProject(asset: MediaAsset): void {
    const activeId = this.activeProjectId();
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

  pause(): void {
    this.isPlaying.set(false);
    if (this.playTimer) {
      clearInterval(this.playTimer);
      this.playTimer = null;
    }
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

  // --- Studio Workflow Actions ---
  runStudioAction(mode: 'transcribe' | 'translate' | 'dub'): void {
    if (this.jobState().running) return;

    const labels = {
      transcribe: 'Ses analiz ediliyor ve altyazı çıkarılıyor...',
      translate: 'Altyazı segmentleri hedef dile çevriliyor...',
      dub: 'AI Dublaj sesleri sentezleniyor...'
    };

    this.jobState.set({ running: true, label: labels[mode], progress: 12 });

    const interval = setInterval(() => {
      const current = this.jobState();
      if (current.progress >= 96) {
        clearInterval(interval);
        this.completeStudioAction(mode);
      } else {
        this.jobState.set({
          ...current,
          progress: Math.min(98, current.progress + 18)
        });
      }
    }, 220);
  }

  private completeStudioAction(mode: 'transcribe' | 'translate' | 'dub'): void {
    const activeId = this.activeProjectId();
    this.projects.update((list) =>
      list.map((p) => {
        if (p.id !== activeId) return p;

        if (mode === 'transcribe' && p.segments.length === 0) {
          const generated: SubtitleSegment[] = [
            {
              id: `seg-${Date.now()}-1`,
              start: 0.5,
              end: 5.5,
              speaker: 'Konuşmacı 1',
              originalText: 'Auto-transcribed opening line from your media track.',
              translatedText: '',
              voice: 'nova',
              status: 'draft'
            },
            {
              id: `seg-${Date.now()}-2`,
              start: 6.2,
              end: 12.0,
              speaker: 'Konuşmacı 1',
              originalText: 'You can edit timings and translations directly in the workspace.',
              translatedText: '',
              voice: 'nova',
              status: 'draft'
            }
          ];
          return { ...p, segments: generated, updatedAt: 'Az önce' };
        }

        if (mode === 'translate') {
          return {
            ...p,
            updatedAt: 'Az önce',
            segments: p.segments.map((s) => ({
              ...s,
              translatedText: s.translatedText || `[${p.targetLang.toUpperCase()}] ${s.originalText}`,
              status: s.status === 'draft' ? 'translated' : s.status
            }))
          };
        }

        if (mode === 'dub') {
          return {
            ...p,
            updatedAt: 'Az önce',
            segments: p.segments.map((s) => ({
              ...s,
              status: 'dubbed'
            }))
          };
        }

        return p;
      })
    );

    this.jobState.set({ running: false, label: '', progress: 0 });
    const doneMessages = {
      transcribe: 'Transkripsiyon tamamlandı.',
      translate: 'Tüm segmentler çevrildi.',
      dub: 'Dublaj kanalı sentezlendi.'
    };
    this.statusMessage.set(doneMessages[mode]);
  }

  exportSrt(which: 'translated' | 'original' = 'translated'): void {
    const project = this.activeProject();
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
}
