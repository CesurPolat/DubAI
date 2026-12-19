import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  signal
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matZoomIn,
  matZoomOut
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { ElectronBridgeService } from '../../../../core/services/electron-bridge.service';
import {
  AudioMixMode,
  SubtitleSegment,
  formatShortTime
} from '../../../../core/models/workspace.models';

export interface TimelineSegmentLayout {
  seg: SubtitleSegment;
  index: number;
  durationLabel: string;
  leftPct: number;
  widthPct: number;
  lane: number;
  laneCount: number;
}

@Component({
  selector: 'app-studio-timeline',
  standalone: true,
  imports: [CommonModule, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matZoomIn,
      matZoomOut
    })
  ],
  templateUrl: './studio-timeline.component.html'
})
export class StudioTimelineComponent implements AfterViewInit, OnDestroy {
  readonly store = inject(WorkspaceStoreService);
  private readonly bridge = inject(ElectronBridgeService);
  readonly formatShortTime = formatShortTime;
  readonly zoomPercent = computed(() => Math.round(this.store.timelineZoom() * 100));

  readonly mixModes: { id: AudioMixMode; label: string }[] = [
    { id: 'original', label: 'Orijinal' },
    { id: 'vocal', label: 'Vokal' },
    { id: 'instrumental', label: 'Arka Plan' },
    { id: 'mix', label: 'Miks' },
    { id: 'dubbed', label: 'Dublaj' }
  ];

  // At 100% zoom (timelineZoom === 1), viewport shows ~12 seconds
  private readonly baseVisibleSeconds = 12;

  @ViewChild('tracksCanvas') tracksCanvas?: ElementRef<HTMLDivElement>;
  @ViewChild('tracksScroll') tracksScroll?: ElementRef<HTMLDivElement>;
  @ViewChild('mainWaveCanvas') mainWaveCanvas?: ElementRef<HTMLCanvasElement>;

  readonly originalPeaks = signal<number[]>([]);
  readonly originalWaveformLoading = signal<boolean>(false);
  readonly instrumentalPeaks = signal<number[]>([]);
  readonly vocalPeaks = signal<number[]>([]);
  readonly dubPeaks = signal<number[]>([]);

  readonly scrollLeftPx = signal<number>(0);
  readonly viewportWidthPx = signal<number>(1000);

  private isScrubbing = false;
  private lastOriginalKey = '';
  private lastInstrumentalKey = '';
  private lastVocalKey = '';
  private lastDubKey = '';
  private resizeObserver: ResizeObserver | null = null;
  private rafDrawId: number | null = null;

  readonly originalTrack = computed(() =>
    this.store.tracks().find((t) => t.id === 'originalAudio')
  );
  readonly dubTrack = computed(() =>
    this.store.tracks().find((t) => t.id === 'dubAudio')
  );

  readonly visibleWindowSeconds = computed(() => {
    const zoom = Math.max(0.01, this.store.timelineZoom());
    return this.baseVisibleSeconds / zoom;
  });

  readonly canvasWidthPercent = computed(() => {
    const total = this.store.duration();
    const win = this.visibleWindowSeconds();
    if (total <= 0 || win <= 0) return 100;
    return Math.max(100, (total / win) * 100);
  });

  readonly visibleTimeRange = computed(() => {
    const total = this.store.duration();
    const viewW = Math.max(1, this.viewportWidthPx());
    const totalW = Math.max(viewW, (this.canvasWidthPercent() / 100) * viewW);
    const left = this.scrollLeftPx();
    const startSec = Math.max(0, (left / totalW) * total);
    const endSec = Math.min(total, ((left + viewW) / totalW) * total);
    return { startSec, endSec };
  });

  readonly rulerStepSec = computed(() => {
    const total = this.store.duration();
    if (total <= 0) return 1;
    const visibleSec = Math.min(total, this.visibleWindowSeconds());
    const targetSecPerTick = visibleSec / 12;
    const niceSteps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
    return niceSteps.find((s) => s >= targetSecPerTick) ?? 1800;
  });

  readonly rulerTicks = computed(() => {
    const total = this.store.duration();
    if (total <= 0) return [];

    const step = this.rulerStepSec();
    const { startSec, endSec } = this.visibleTimeRange();
    const first = Math.max(0, Math.floor((startSec - step) / step) * step);
    const last = Math.min(total, endSec + step);

    const ticks: { sec: number; leftPct: number; label: string }[] = [];
    for (let s = first; s <= last + 0.0001; s += step) {
      const cleanSec = Math.round(s * 10) / 10;
      ticks.push({
        sec: cleanSec,
        leftPct: (cleanSec / total) * 100,
        label:
          step < 1
            ? `${formatShortTime(Math.floor(cleanSec))}.${Math.round((cleanSec % 1) * 10)}`
            : formatShortTime(cleanSec)
      });
    }
    return ticks;
  });

  readonly layoutSegments = computed<TimelineSegmentLayout[]>(() => {
    const total = this.store.duration();
    const rawSegs = this.store.activeProject()?.segments ?? [];
    if (total <= 0 || rawSegs.length === 0) return [];

    const sorted = [...rawSegs]
      .map((seg, origIdx) => ({ seg, origIdx }))
      .sort((a, b) => a.seg.start - b.seg.start || a.seg.end - b.seg.end);

    const tolerance = 0.05;
    const maxLanes = 2;

    // Group into local overlapping clusters so one overlapping sign in an episode
    // never squishes every other non-overlapping dialogue segment on the timeline.
    const clusters: Array<Array<{ seg: SubtitleSegment; index: number; start: number; end: number }>> = [];
    let currentCluster: Array<{ seg: SubtitleSegment; index: number; start: number; end: number }> = [];
    let clusterEnd = -1;

    for (let i = 0; i < sorted.length; i++) {
      const { seg } = sorted[i];
      const start = Math.max(0, Math.min(total, seg.start));
      const end = Math.max(start, Math.min(total, seg.end));
      const item = { seg, index: i + 1, start, end };

      if (currentCluster.length === 0 || start < clusterEnd - tolerance) {
        currentCluster.push(item);
        clusterEnd = Math.max(clusterEnd, end);
      } else {
        clusters.push(currentCluster);
        currentCluster = [item];
        clusterEnd = end;
      }
    }
    if (currentCluster.length > 0) {
      clusters.push(currentCluster);
    }

    const result: TimelineSegmentLayout[] = [];

    for (const cluster of clusters) {
      const laneEnds: number[] = [];
      const assigned: Array<{
        seg: SubtitleSegment;
        index: number;
        lane: number;
        start: number;
        visualEnd: number;
      }> = [];

      for (const item of cluster) {
        let chosenLane = -1;
        for (let l = 0; l < laneEnds.length; l++) {
          if (laneEnds[l] <= item.start + tolerance) {
            chosenLane = l;
            break;
          }
        }
        if (chosenLane === -1) {
          if (laneEnds.length < maxLanes) {
            chosenLane = laneEnds.length;
            laneEnds.push(item.end);
          } else {
            // Pick the lane that finishes earliest so we stay within maxLanes
            chosenLane = 0;
            for (let l = 1; l < laneEnds.length; l++) {
              if (laneEnds[l] < laneEnds[chosenLane]) chosenLane = l;
            }
            laneEnds[chosenLane] = Math.max(laneEnds[chosenLane], item.end);
          }
        } else {
          laneEnds[chosenLane] = Math.max(laneEnds[chosenLane], item.end);
        }

        assigned.push({
          seg: item.seg,
          index: item.index,
          lane: chosenLane,
          start: item.start,
          visualEnd: item.end
        });
      }

      const laneCount = Math.max(1, Math.min(maxLanes, laneEnds.length));

      const byLane = new Map<number, typeof assigned>();
      for (const item of assigned) {
        const list = byLane.get(item.lane) ?? [];
        list.push(item);
        byLane.set(item.lane, list);
      }
      for (const list of byLane.values()) {
        for (let i = 0; i < list.length - 1; i++) {
          const nextStart = list[i + 1].start;
          if (list[i].visualEnd > nextStart) {
            list[i].visualEnd = nextStart;
          }
        }
      }

      for (const { seg, index, lane, start, visualEnd } of assigned) {
        const dur = Math.max(0, visualEnd - start);
        const realDur = Math.max(0, seg.end - seg.start);
        result.push({
          seg,
          index,
          durationLabel: `${realDur.toFixed(2).replace('.', ',')}s`,
          leftPct: (start / total) * 100,
          widthPct: (dur / total) * 100,
          lane,
          laneCount
        });
      }
    }

    return result;
  });

  readonly visibleLayoutSegments = computed<TimelineSegmentLayout[]>(() => {
    const all = this.layoutSegments();
    if (all.length <= 40) return all;
    const { startSec, endSec } = this.visibleTimeRange();
    const pad = Math.max(2, this.visibleWindowSeconds() * 0.25);
    return all.filter((item) => item.seg.end >= startSec - pad && item.seg.start <= endSec + pad);
  });

  readonly playheadPercent = computed(() => {
    const total = this.store.duration();
    if (total <= 0) return 0;
    return Math.min(100, Math.max(0, (this.store.currentTime() / total) * 100));
  });

  readonly waveformEmptyHint = computed<string>(() => {
    const media = this.store.activeMedia();
    if (!media) return '';
    if (this.originalWaveformLoading()) return 'Ses dalgası analiz ediliyor...';
    const mode = this.store.audioMixMode();
    if (mode === 'vocal' && this.vocalPeaks().length === 0) {
      return 'UVR vokal kanalı henüz üretilmedi — temiz vokal dalgası UVR sonrası görünür';
    }
    if (mode === 'instrumental' && this.instrumentalPeaks().length === 0) {
      return 'UVR arka plan henüz ayrıştırılmadı — müzik/efekt dalgası UVR sonrası görünür';
    }
    if (mode === 'dubbed' && this.dubPeaks().length === 0) {
      return 'Dublaj henüz üretilmedi — Türkçe ses dalgası dublaj sonrası görünür';
    }
    return '';
  });

  constructor() {
    // Load real audio waveforms whenever active media or dub track changes
    effect(() => {
      const media = this.store.activeMedia();
      const origKey = media ? `${media.id}|${media.localFilePath || media.objectUrl || ''}` : '';
      const duration = this.store.duration();
      const instKey = media
        ? `${duration}|${media.id}|${media.instrumentalPath || ''}|${media.instrumentalUrl || ''}`
        : '';
      const vocalKey = media
        ? `${duration}|${media.id}|${media.vocalPath || ''}|${media.vocalUrl || ''}`
        : '';
      const dubKey = media ? `${duration}|${media.id}|${media.dubTrackPath || ''}|${media.dubTrackUrl || ''}` : '';

      if (origKey !== this.lastOriginalKey) {
        this.lastOriginalKey = origKey;
        if (!media) {
          this.originalPeaks.set([]);
          this.originalWaveformLoading.set(false);
        } else {
          this.loadOriginalWaveform(media.localFilePath, media.objectUrl || media.previewUrl, origKey);
        }
      }

      if (instKey !== this.lastInstrumentalKey) {
        this.lastInstrumentalKey = instKey;
        if (!media?.instrumentalPath && !media?.instrumentalUrl) {
          this.instrumentalPeaks.set([]);
        } else {
          this.loadInstrumentalWaveform(media.instrumentalPath, media.instrumentalUrl, instKey, duration);
        }
      }

      if (vocalKey !== this.lastVocalKey) {
        this.lastVocalKey = vocalKey;
        if (!media?.vocalPath && !media?.vocalUrl) {
          this.vocalPeaks.set([]);
        } else {
          this.loadVocalWaveform(media.vocalPath, media.vocalUrl, vocalKey, duration);
        }
      }

      if (dubKey !== this.lastDubKey) {
        this.lastDubKey = dubKey;
        if (!media?.dubTrackPath && !media?.dubTrackUrl) {
          this.dubPeaks.set([]);
        } else {
          this.loadDubWaveform(media.dubTrackPath, media.dubTrackUrl, dubKey, duration);
        }
      }
    });

    // Redraw waveform canvas when peaks, mixMode, zoom, mute/solo, or playhead change
    effect(() => {
      this.originalPeaks();
      this.instrumentalPeaks();
      this.vocalPeaks();
      this.dubPeaks();
      this.store.audioMixMode();
      this.store.tracks();
      this.canvasWidthPercent();
      this.playheadPercent();
      this.scheduleWaveformDraw();
    });

    // Keep playhead visible inside horizontal scroll viewport
    effect(() => {
      const pct = this.playheadPercent();
      const widthPct = this.canvasWidthPercent();
      const playing = this.store.isPlaying();
      const scrollEl = this.tracksScroll?.nativeElement;
      if (!scrollEl || widthPct <= 100.5 || this.isScrubbing) return;

      const viewWidth = scrollEl.clientWidth;
      const totalWidth = Math.max(viewWidth, (widthPct / 100) * viewWidth);
      if (totalWidth <= viewWidth) return;

      const playheadX = (pct / 100) * totalWidth;
      const margin = viewWidth * 0.12;

      if (playheadX < scrollEl.scrollLeft + margin || playheadX > scrollEl.scrollLeft + viewWidth - margin) {
        const nextLeft = Math.max(0, playheadX - viewWidth * (playing ? 0.2 : 0.45));
        scrollEl.scrollTo({
          left: nextLeft,
          behavior: playing ? 'auto' : 'smooth'
        });
        this.scrollLeftPx.set(nextLeft);
      }
    });
  }

  ngAfterViewInit(): void {
    const scrollEl = this.tracksScroll?.nativeElement;
    if (scrollEl) {
      this.viewportWidthPx.set(Math.max(1, scrollEl.clientWidth));
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(() => {
          this.viewportWidthPx.set(Math.max(1, scrollEl.clientWidth));
          this.scheduleWaveformDraw();
        });
        this.resizeObserver.observe(scrollEl);
      }
    }
    this.scheduleWaveformDraw();
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    if (this.rafDrawId !== null) {
      cancelAnimationFrame(this.rafDrawId);
    }
  }

  onTimelineScroll(): void {
    const scrollEl = this.tracksScroll?.nativeElement;
    if (scrollEl) {
      this.scrollLeftPx.set(scrollEl.scrollLeft);
    }
    this.scheduleWaveformDraw();
  }

  private async loadOriginalWaveform(
    localFilePath: string | undefined,
    fallbackUrl: string | undefined,
    requestKey: string
  ): Promise<void> {
    this.originalWaveformLoading.set(true);
    try {
      let peaks: number[] = [];
      if (localFilePath && this.bridge.isElectron) {
        peaks = await this.bridge.extractWaveform(localFilePath, 120000);
      } else if (fallbackUrl) {
        peaks = await this.decodeWaveformInBrowser(fallbackUrl, 4000);
      }
      if (this.lastOriginalKey === requestKey) {
        this.originalPeaks.set(peaks);
      }
    } catch {
      if (this.lastOriginalKey === requestKey) {
        this.originalPeaks.set([]);
      }
    } finally {
      if (this.lastOriginalKey === requestKey) {
        this.originalWaveformLoading.set(false);
      }
    }
  }

  private async loadInstrumentalWaveform(
    instrumentalPath: string | undefined,
    instrumentalUrl: string | undefined,
    requestKey: string,
    duration: number
  ): Promise<void> {
    try {
      let peaks: number[] = [];
      if (instrumentalPath && this.bridge.isElectron) {
        peaks = await this.bridge.extractWaveform(instrumentalPath, 120000, duration);
      } else if (instrumentalUrl) {
        peaks = await this.decodeWaveformInBrowser(instrumentalUrl, 4000, duration);
      }
      if (this.lastInstrumentalKey === requestKey) {
        this.instrumentalPeaks.set(peaks);
      }
    } catch {
      if (this.lastInstrumentalKey === requestKey) {
        this.instrumentalPeaks.set([]);
      }
    }
  }

  private async loadVocalWaveform(
    vocalPath: string | undefined,
    vocalUrl: string | undefined,
    requestKey: string,
    duration: number
  ): Promise<void> {
    try {
      let peaks: number[] = [];
      if (vocalPath && this.bridge.isElectron) {
        peaks = await this.bridge.extractWaveform(vocalPath, 120000, duration);
      } else if (vocalUrl) {
        peaks = await this.decodeWaveformInBrowser(vocalUrl, 4000, duration);
      }
      if (this.lastVocalKey === requestKey) {
        this.vocalPeaks.set(peaks);
      }
    } catch {
      if (this.lastVocalKey === requestKey) {
        this.vocalPeaks.set([]);
      }
    }
  }

  private async loadDubWaveform(
    dubTrackPath: string | undefined,
    dubTrackUrl: string | undefined,
    requestKey: string,
    duration: number
  ): Promise<void> {
    try {
      let peaks: number[] = [];
      if (dubTrackPath && this.bridge.isElectron) {
        peaks = await this.bridge.extractWaveform(dubTrackPath, 120000, duration);
      } else if (dubTrackUrl) {
        peaks = await this.decodeWaveformInBrowser(dubTrackUrl, 4000, duration);
      }
      if (this.lastDubKey === requestKey) {
        this.dubPeaks.set(peaks);
      }
    } catch {
      if (this.lastDubKey === requestKey) {
        this.dubPeaks.set([]);
      }
    }
  }

  private async decodeWaveformInBrowser(url: string, targetSamples: number, duration = 0): Promise<number[]> {
    try {
      const res = await fetch(url);
      if (!res.ok) return [];
      const arrBuf = await res.arrayBuffer();
      const ctx = new AudioContext();
      try {
        const audioBuf = await ctx.decodeAudioData(arrBuf);
        const channel = audioBuf.getChannelData(0);
        const frames = duration > 0 ? Math.round(duration * audioBuf.sampleRate) : channel.length;
        const count = Math.min(targetSamples, frames);
        const step = frames / count;
        const peaks = new Array<number>(count);
        let maxVal = 0;
        for (let i = 0; i < count; i++) {
          let peak = 0;
          const start = Math.floor(i * step);
          const end = Math.min(channel.length, Math.floor((i + 1) * step));
          for (let j = start; j < end; j++) {
            const v = Math.abs(channel[j]);
            if (v > peak) peak = v;
          }
          peaks[i] = peak;
          if (peak > maxVal) maxVal = peak;
        }
        const norm = maxVal > 0.01 ? 1 / maxVal : 1;
        return peaks.map((p) => Math.min(1, p * norm));
      } finally {
        ctx.close().catch(() => {});
      }
    } catch {
      return [];
    }
  }

  private scheduleWaveformDraw(): void {
    if (this.rafDrawId !== null) return;
    this.rafDrawId = requestAnimationFrame(() => {
      this.rafDrawId = null;
      this.drawUnifiedWaveform();
    });
  }

  private drawUnifiedWaveform(): void {
    const canvas = this.mainWaveCanvas?.nativeElement;
    const scrollEl = this.tracksScroll?.nativeElement;
    if (!canvas || !scrollEl) return;

    const viewW = scrollEl.clientWidth;
    const totalW = Math.max(viewW, scrollEl.scrollWidth);
    const scrollLeft = scrollEl.scrollLeft;
    const cssH = Math.max(40, canvas.parentElement?.clientHeight || 160);
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    if (canvas.style.width !== `${viewW}px`) {
      canvas.style.width = `${viewW}px`;
    }
    const targetW = Math.round(viewW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, viewW, cssH);

    const totalDur = this.store.duration();
    const startFrac = scrollLeft / totalW;
    const endFrac = (scrollLeft + viewW) / totalW;

    // 1. Subtitle Edit-style dark grid
    const midY = cssH / 2;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
    ctx.lineWidth = 1;

    // Horizontal grid lines
    const hRows = 8;
    for (let r = 1; r < hRows; r++) {
      const y = Math.round((r / hRows) * cssH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(viewW, y);
      ctx.stroke();
    }

    // Vertical grid lines (sub-divisions of ruler step)
    if (totalDur > 0) {
      const step = this.rulerStepSec();
      const subStep = step / 5;
      const startSec = startFrac * totalDur;
      const endSec = endFrac * totalDur;
      const firstSub = Math.floor(startSec / subStep) * subStep;

      for (let s = firstSub; s <= endSec; s += subStep) {
        const frac = s / totalDur;
        const x = Math.round(((frac - startFrac) / (endFrac - startFrac)) * viewW) + 0.5;
        if (x < 0 || x > viewW) continue;
        const isMajor = Math.abs(Math.round(s / step) * step - s) < 0.01;
        ctx.strokeStyle = isMajor ? 'rgba(255, 255, 255, 0.09)' : 'rgba(255, 255, 255, 0.035)';
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, cssH);
        ctx.stroke();
      }
    }

    // Center baseline
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.fillRect(0, Math.floor(midY), viewW, 1);

    // 2. Draw waveform(s) according to selected audioMixMode
    const mode = this.store.audioMixMode();
    const origMuted = this.store.isTrackEffectivelyMuted('originalAudio');
    const dubMuted = this.store.isTrackEffectivelyMuted('dubAudio');
    const orig = this.originalPeaks();
    const inst = this.instrumentalPeaks();
    const vocal = this.vocalPeaks();
    const dub = this.dubPeaks();
    const maxAmp = Math.max(12, midY - 22); // Leave room at top/bottom for subtitle text & #idx

    if (mode === 'original') {
      if (orig.length > 0) {
        this.paintPeaks(
          ctx,
          orig,
          viewW,
          midY,
          maxAmp,
          startFrac,
          endFrac,
          origMuted ? 'rgba(163, 230, 53, 0.25)' : '#a3e635'
        );
      }
    } else if (mode === 'vocal') {
      if (vocal.length > 0) {
        this.paintPeaks(
          ctx,
          vocal,
          viewW,
          midY,
          maxAmp,
          startFrac,
          endFrac,
          origMuted ? 'rgba(251, 191, 36, 0.25)' : '#fbbf24'
        );
      }
    } else if (mode === 'instrumental') {
      if (inst.length > 0) {
        this.paintPeaks(
          ctx,
          inst,
          viewW,
          midY,
          maxAmp,
          startFrac,
          endFrac,
          origMuted ? 'rgba(167, 139, 250, 0.25)' : '#a78bfa'
        );
      }
    } else if (mode === 'dubbed') {
      if (dub.length > 0) {
        this.paintPeaks(
          ctx,
          dub,
          viewW,
          midY,
          maxAmp,
          startFrac,
          endFrac,
          dubMuted ? 'rgba(52, 211, 153, 0.25)' : '#34d399'
        );
      }
    } else {
      // 'mix': UVR instrumental (if available) or original softly in background + Turkish Dub in foreground
      const hasInst = inst.length > 0;
      const bgPeaks = hasInst ? inst : orig;
      if (bgPeaks.length > 0) {
        const bgColor = hasInst
          ? origMuted
            ? 'rgba(167, 139, 250, 0.14)'
            : 'rgba(167, 139, 250, 0.42)'
          : origMuted
            ? 'rgba(163, 230, 53, 0.12)'
            : 'rgba(163, 230, 53, 0.36)';
        this.paintPeaks(
          ctx,
          bgPeaks,
          viewW,
          midY,
          maxAmp,
          startFrac,
          endFrac,
          bgColor
        );
      }
      if (dub.length > 0) {
        this.paintPeaks(
          ctx,
          dub,
          viewW,
          midY,
          maxAmp,
          startFrac,
          endFrac,
          dubMuted ? 'rgba(52, 211, 153, 0.2)' : 'rgba(52, 211, 153, 0.88)'
        );
      }
    }

    ctx.restore();
  }

  private paintPeaks(
    ctx: CanvasRenderingContext2D,
    peaks: number[],
    viewW: number,
    midY: number,
    maxAmp: number,
    startFrac: number,
    endFrac: number,
    color: string
  ): void {
    const span = endFrac - startFrac;
    const len = peaks.length;
    if (len === 0 || viewW <= 0 || span <= 0) return;

    const bucketsPerPx = (span * len) / viewW;
    const amps = new Float32Array(viewW);

    for (let x = 0; x < viewW; x++) {
      let peak = 0;
      if (bucketsPerPx < 1) {
        // Zoomed in: smoothly interpolate between neighboring buckets to avoid blocky stair-steps
        const exactIdx = (startFrac + ((x + 0.5) / viewW) * span) * (len - 1);
        const i0 = Math.max(0, Math.min(len - 1, Math.floor(exactIdx)));
        const i1 = Math.max(0, Math.min(len - 1, i0 + 1));
        const frac = exactIdx - i0;
        peak = peaks[i0] * (1 - frac) + peaks[i1] * frac;
      } else {
        const f0 = startFrac + (x / viewW) * span;
        const f1 = startFrac + ((x + 1) / viewW) * span;
        const idx0 = Math.max(0, Math.min(len - 1, Math.floor(f0 * len)));
        const idx1 = Math.max(idx0 + 1, Math.min(len, Math.ceil(f1 * len)));
        for (let j = idx0; j < idx1; j++) {
          if (peaks[j] > peak) peak = peaks[j];
        }
      }
      amps[x] = peak === 0 ? 0 : Math.pow(peak, 0.72) * maxAmp;
    }

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, midY - amps[0]);
    for (let x = 1; x < viewW; x++) {
      ctx.lineTo(x, midY - amps[x]);
    }
    for (let x = viewW - 1; x >= 0; x--) {
      ctx.lineTo(x, midY + amps[x]);
    }
    ctx.closePath();
    ctx.fill();
  }

  onTimelineWheel(event: WheelEvent): void {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      this.store.adjustZoom(event.deltaY < 0 ? 1 : -1);
    }
  }

  onPointerDown(event: MouseEvent): void {
    this.isScrubbing = true;
    this.seekFromEvent(event);
  }

  onPointerMove(event: MouseEvent): void {
    if (!this.isScrubbing) return;
    this.seekFromEvent(event);
  }

  onPointerUp(): void {
    this.isScrubbing = false;
  }

  private seekFromEvent(event: MouseEvent): void {
    const el = this.tracksCanvas?.nativeElement;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    this.store.seek(ratio * this.store.duration());
  }
}
