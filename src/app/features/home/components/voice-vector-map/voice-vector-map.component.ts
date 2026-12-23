import { I18nService } from '../../../../core/services/i18n.service';
import { TranslatePipe } from '@ngx-translate/core';
import { Component, HostListener, computed, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matCallMerge,
  matCenterFocusStrong,
  matCheck,
  matClose,
  matHub,
  matPlayArrow,
  matRefresh,
  matUndo,
  matZoomIn,
  matZoomOut
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import {
  AI_VOICES,
  SubtitleSegment,
  VoiceVectorCluster,
  VoiceVectorPoint,
  formatShortTime
} from '../../../../core/models/workspace.models';

export interface RenderedVectorPoint {
  point: VoiceVectorPoint;
  segment: SubtitleSegment;
  index: number;
  sx: number; // SVG x (0..320)
  sy: number; // SVG y (0..260)
  groupKey: string;
  groupLabel: string;
  color: string;
}

export interface RenderedVectorCluster {
  cluster: VoiceVectorCluster;
  sx: number;
  sy: number;
  label: string;
  color: string;
  groupKey: string;
}

export interface LegendItem {
  key: string;
  label: string;
  color: string;
  count: number;
  medianPitchHz: number | null;
}

export interface VectorLink {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  sim: number;
  kind: 'centroid' | 'neighbor' | 'cluster';
  mx: number;
  my: number;
}

const PALETTE = [
  '#38bdf8', // sky
  '#f472b6', // pink
  '#34d399', // emerald
  '#fbbf24', // amber
  '#a78bfa', // violet
  '#fb7185', // rose
  '#2dd4bf', // teal
  '#fb923c', // orange
  '#60a5fa', // blue
  '#c084fc', // purple
  '#a3e635', // lime
  '#facc15'  // yellow
];

const VIEW_W = 320;
const VIEW_H = 260;
const PAD = 28;

@Component({
  selector: 'app-voice-vector-map',
  standalone: true,
  imports: [TranslatePipe, CommonModule, FormsModule, NgIcon],
  providers: [
    provideIcons({
      matCallMerge,
      matCenterFocusStrong,
      matCheck,
      matClose,
      matHub,
      matPlayArrow,
      matRefresh,
      matUndo,
      matZoomIn,
      matZoomOut
    })
  ],
  templateUrl: './voice-vector-map.component.html'
})
export class VoiceVectorMapComponent {
  private readonly i18n = inject(I18nService);
  readonly store = inject(WorkspaceStoreService);
  readonly voices = AI_VOICES;
  readonly formatShortTime = formatShortTime;
  readonly viewW = VIEW_W;
  readonly viewH = VIEW_H;

  // Controls
  readonly colorBy = signal<'speaker' | 'cluster'>('speaker');
  readonly jumpToSubtitleOnClick = signal<boolean>(false);
  readonly showCentroidVectors = signal<boolean>(true);
  readonly isolatedGroup = signal<string | null>(null);
  readonly hoveredSegmentId = signal<string | null>(null);
  readonly editGroupName = signal<string>('');
  readonly editGroupVoice = signal<string>('nova');
  readonly mergeTargetKey = signal<string>('');

  // Pan & Zoom state in SVG coordinates
  readonly zoom = signal<number>(1);
  readonly panX = signal<number>(0);
  readonly panY = signal<number>(0);

  private isPanning = false;
  private panStartClientX = 0;
  private panStartClientY = 0;
  private panOriginX = 0;
  private panOriginY = 0;
  private didDrag = false;
  private autoLoadedProjectKey = '';

  readonly activePlayheadId = computed(() => this.store.activeSegmentAtPlayhead()?.id ?? null);

  readonly hasNamedSpeakers = computed(() => {
    const segs = this.store.activeProject().segments;
    return segs.some((s) => {
      const sp = (s.speaker || '').trim();
      return sp.length > 0 && !/^konuşmacı\s*\d*$/i.test(sp);
    });
  });

  readonly effectiveColorBy = computed<'speaker' | 'cluster'>(() => {
    if (this.colorBy() === 'speaker' && this.hasNamedSpeakers()) {
      return 'speaker';
    }
    return 'cluster';
  });

  readonly viewTransform = computed(
    () => `translate(${this.panX().toFixed(1)}, ${this.panY().toFixed(1)}) scale(${this.zoom().toFixed(3)})`
  );

  // Map segmentId -> { segment, index }
  private readonly segmentLookup = computed(() => {
    const map = new Map<string, { segment: SubtitleSegment; index: number }>();
    const segs = this.store.activeProject().segments;
    for (let i = 0; i < segs.length; i++) {
      map.set(segs[i].id, { segment: segs[i], index: i + 1 });
    }
    return map;
  });

  // Dominant speaker name per clusterId from live segments
  private readonly clusterSpeakerName = computed(() => {
    const vecMap = this.store.activeVoiceVectorMap();
    const lookup = this.segmentLookup();
    const result = new Map<string, string>();
    if (!vecMap) return result;

    const counts = new Map<string, Map<string, number>>();
    for (const pt of vecMap.points) {
      const seg = lookup.get(pt.segmentId)?.segment;
      const name = (seg?.speaker || pt.matchedSpeaker || '').trim();
      if (!name || /^konuşmacı\s*\d*$/i.test(name)) continue;
      const m = counts.get(pt.clusterId) ?? new Map<string, number>();
      m.set(name, (m.get(name) || 0) + 1);
      counts.set(pt.clusterId, m);
    }
    for (const [cid, m] of counts.entries()) {
      let best = '';
      let bestCount = 0;
      for (const [name, c] of m.entries()) {
        if (c > bestCount) {
          best = name;
          bestCount = c;
        }
      }
      if (best) result.set(cid, best);
    }
    return result;
  });

  // Stable color assignment per classification key
  private readonly groupColors = computed(() => {
    const vecMap = this.store.activeVoiceVectorMap();
    const lookup = this.segmentLookup();
    const mode = this.effectiveColorBy();
    const colorMap = new Map<string, string>();
    if (!vecMap) return colorMap;

    const freq = new Map<string, number>();
    for (const pt of vecMap.points) {
      const seg = lookup.get(pt.segmentId)?.segment;
      const key =
        mode === 'speaker'
          ? (seg?.speaker?.trim() || pt.clusterId)
          : pt.clusterId;
      freq.set(key, (freq.get(key) || 0) + 1);
    }

    const ordered = Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k);

    ordered.forEach((k, idx) => {
      colorMap.set(k, PALETTE[idx % PALETTE.length]);
    });
    return colorMap;
  });

  readonly renderedPoints = computed<RenderedVectorPoint[]>(() => {
    const vecMap = this.store.activeVoiceVectorMap();
    const lookup = this.segmentLookup();
    const colors = this.groupColors();
    const mode = this.effectiveColorBy();
    if (!vecMap) return [];

    const out: RenderedVectorPoint[] = [];
    for (const pt of vecMap.points) {
      const found = lookup.get(pt.segmentId);
      if (!found) continue;
      const speakerName = found.segment.speaker?.trim() || '';
      const groupKey = mode === 'speaker' ? (speakerName || pt.clusterId) : pt.clusterId;
      const groupLabel =
        mode === 'speaker'
          ? (speakerName || pt.clusterId)
          : (this.clusterSpeakerName().get(pt.clusterId)
              ? `${pt.clusterId} • ${this.clusterSpeakerName().get(pt.clusterId)}`
              : pt.clusterId);
      out.push({
        point: pt,
        segment: found.segment,
        index: found.index,
        sx: this.toSvgX(pt.x),
        sy: this.toSvgY(pt.y),
        groupKey,
        groupLabel,
        color: colors.get(groupKey) ?? '#94a3b8'
      });
    }
    return out;
  });

  readonly renderedClusters = computed<RenderedVectorCluster[]>(() => {
    const vecMap = this.store.activeVoiceVectorMap();
    const colors = this.groupColors();
    const mode = this.effectiveColorBy();
    const names = this.clusterSpeakerName();
    if (!vecMap) return [];

    return vecMap.clusters.map((c) => {
      const spName = names.get(c.clusterId) || c.matchedSpeaker || '';
      const groupKey = mode === 'speaker' ? (spName || c.clusterId) : c.clusterId;
      const label = spName || c.clusterId;
      return {
        cluster: c,
        sx: this.toSvgX(c.x),
        sy: this.toSvgY(c.y),
        label,
        color: colors.get(groupKey) ?? '#94a3b8',
        groupKey
      };
    });
  });

  readonly legendItems = computed<LegendItem[]>(() => {
    const pts = this.renderedPoints();
    const clusters = this.renderedClusters();
    const map = new Map<string, { label: string; color: string; count: number; pitches: number[] }>();

    for (const rp of pts) {
      const cur = map.get(rp.groupKey) ?? {
        label: rp.groupLabel,
        color: rp.color,
        count: 0,
        pitches: []
      };
      cur.count++;
      if (rp.point.pitchHz && rp.point.pitchHz > 0) {
        cur.pitches.push(rp.point.pitchHz);
      }
      map.set(rp.groupKey, cur);
    }

    // Fallback median pitch from clusters if needed
    const clusterPitch = new Map(clusters.map((c) => [c.groupKey, c.cluster.medianPitchHz]));

    return Array.from(map.entries())
      .map(([key, v]) => {
        v.pitches.sort((a, b) => a - b);
        const med =
          v.pitches.length > 0
            ? Math.round(v.pitches[Math.floor(v.pitches.length / 2)])
            : clusterPitch.get(key) ?? null;
        return {
          key,
          label: v.label,
          color: v.color,
          count: v.count,
          medianPitchHz: med
        };
      })
      .sort((a, b) => b.count - a.count);
  });

  readonly focusedPoint = computed<RenderedVectorPoint | null>(() => {
    const id = this.hoveredSegmentId() ?? this.store.selectedSegmentId() ?? this.activePlayheadId();
    if (!id) return null;
    return this.renderedPoints().find((p) => p.point.segmentId === id) ?? null;
  });

  readonly reassignTargets = computed(() => {
    const allPts = this.renderedPoints();
    const byKey = new Map<string, RenderedVectorPoint[]>();
    for (const p of allPts) {
      const arr = byKey.get(p.groupKey) ?? [];
      arr.push(p);
      byKey.set(p.groupKey, arr);
    }

    return Array.from(byKey.entries())
      .map(([key, members]) => {
        const speakerCounts = new Map<string, number>();
        const voiceCounts = new Map<string, number>();
        const clusterCounts = new Map<string, number>();
        for (const m of members) {
          const sp = (m.segment.speaker || '').trim();
          if (sp) speakerCounts.set(sp, (speakerCounts.get(sp) || 0) + 1);
          if (m.segment.voice) voiceCounts.set(m.segment.voice, (voiceCounts.get(m.segment.voice) || 0) + 1);
          clusterCounts.set(m.point.clusterId, (clusterCounts.get(m.point.clusterId) || 0) + 1);
        }
        const topSpeaker =
          Array.from(speakerCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? members[0].groupLabel;
        const topVoice =
          Array.from(voiceCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'nova';
        const primaryClusterId =
          Array.from(clusterCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? members[0].point.clusterId;

        return {
          key,
          label: members[0].groupLabel,
          count: members.length,
          topSpeaker,
          topVoice,
          primaryClusterId
        };
      })
      .sort((a, b) => b.count - a.count);
  });

  readonly selectedGroupInfo = computed(() => {
    const key = this.isolatedGroup();
    if (!key) return null;
    const members = this.renderedPoints().filter((p) => p.groupKey === key);
    if (members.length === 0) return null;

    // Dominant speaker & voice among members
    const speakerCounts = new Map<string, number>();
    const voiceCounts = new Map<string, number>();
    for (const m of members) {
      const sp = (m.segment.speaker || '').trim();
      if (sp) speakerCounts.set(sp, (speakerCounts.get(sp) || 0) + 1);
      if (m.segment.voice) voiceCounts.set(m.segment.voice, (voiceCounts.get(m.segment.voice) || 0) + 1);
    }
    const topSpeaker =
      Array.from(speakerCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? members[0].groupLabel;
    const topVoice =
      Array.from(voiceCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'nova';

    const clusterIds = Array.from(new Set(members.map((m) => m.point.clusterId)));

    return {
      key,
      label: members[0].groupLabel,
      color: members[0].color,
      count: members.length,
      segmentIds: members.map((m) => m.point.segmentId),
      clusterIds,
      topSpeaker,
      topVoice
    };
  });

  readonly mergeCandidates = computed(() => {
    const grp = this.selectedGroupInfo();
    const vecMap = this.store.activeVoiceVectorMap();
    if (!grp || !vecMap) return [];

    const allPts = this.renderedPoints();
    const clusterById = new Map(vecMap.clusters.map((c) => [c.clusterId, c]));
    const byKey = new Map<string, RenderedVectorPoint[]>();
    for (const p of allPts) {
      if (p.groupKey === grp.key) continue;
      const arr = byKey.get(p.groupKey) ?? [];
      arr.push(p);
      byKey.set(p.groupKey, arr);
    }

    const candidates = Array.from(byKey.entries()).map(([key, members]) => {
      const speakerCounts = new Map<string, number>();
      const voiceCounts = new Map<string, number>();
      const clusterCounts = new Map<string, number>();
      for (const m of members) {
        const sp = (m.segment.speaker || '').trim();
        if (sp) speakerCounts.set(sp, (speakerCounts.get(sp) || 0) + 1);
        if (m.segment.voice) voiceCounts.set(m.segment.voice, (voiceCounts.get(m.segment.voice) || 0) + 1);
        clusterCounts.set(m.point.clusterId, (clusterCounts.get(m.point.clusterId) || 0) + 1);
      }

      const topSpeaker =
        Array.from(speakerCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? members[0].groupLabel;
      const topVoice =
        Array.from(voiceCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'nova';
      const primaryClusterId =
        Array.from(clusterCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? members[0].point.clusterId;

      // Best 512D cosine similarity between any cluster in source group and any cluster in target group
      let bestSim: number | null = null;
      for (const srcCid of grp.clusterIds) {
        const srcCl = clusterById.get(srcCid);
        if (!srcCl?.similarities) continue;
        for (const tgtCid of clusterCounts.keys()) {
          const s = srcCl.similarities[tgtCid];
          if (typeof s === 'number' && (bestSim === null || s > bestSim)) {
            bestSim = s;
          }
        }
      }

      return {
        key,
        label: members[0].groupLabel,
        count: members.length,
        topSpeaker,
        topVoice,
        primaryClusterId,
        similarity: bestSim
      };
    });

    return candidates.sort((a, b) => (b.similarity ?? -1) - (a.similarity ?? -1) || b.count - a.count);
  });

  // Background subtle centroid-to-point vectors
  readonly centroidVectors = computed<Array<{ x1: number; y1: number; x2: number; y2: number; color: string; groupKey: string }>>(() => {
    if (!this.showCentroidVectors()) return [];
    const pts = this.renderedPoints();
    const clusterPos = new Map(this.renderedClusters().map((c) => [c.cluster.clusterId, c]));
    const lines: Array<{ x1: number; y1: number; x2: number; y2: number; color: string; groupKey: string }> = [];
    for (const p of pts) {
      const c = clusterPos.get(p.point.clusterId);
      if (!c) continue;
      lines.push({
        x1: c.sx,
        y1: c.sy,
        x2: p.sx,
        y2: p.sy,
        color: p.color,
        groupKey: p.groupKey
      });
    }
    return lines;
  });

  // Active vector proximity lines for the hovered/selected point
  readonly activeProximityLinks = computed<VectorLink[]>(() => {
    const fp = this.focusedPoint();
    if (!fp) return [];
    const ptsById = new Map(this.renderedPoints().map((p) => [p.point.segmentId, p]));
    const clusterById = new Map(this.renderedClusters().map((c) => [c.cluster.clusterId, c]));
    const links: VectorLink[] = [];

    const ownCluster = clusterById.get(fp.point.clusterId);
    if (ownCluster) {
      links.push({
        x1: fp.sx,
        y1: fp.sy,
        x2: ownCluster.sx,
        y2: ownCluster.sy,
        sim: fp.point.centroidSim,
        kind: 'centroid',
        mx: (fp.sx + ownCluster.sx) / 2,
        my: (fp.sy + ownCluster.sy) / 2
      });
    }

    for (const n of fp.point.nearest.slice(0, 3)) {
      const target = ptsById.get(n.id);
      if (!target) continue;
      links.push({
        x1: fp.sx,
        y1: fp.sy,
        x2: target.sx,
        y2: target.sy,
        sim: n.sim,
        kind: 'neighbor',
        mx: (fp.sx + target.sx) / 2,
        my: (fp.sy + target.sy) / 2
      });
    }
    return links;
  });

  constructor() {
    // Load multi-emotion TTS calibration status once the Vector tab is opened
    effect(() => {
      if (this.store.inspectorTab() === 'vectors') {
        void this.store.loadVoiceCatalogStatus();
      }
    });

    // Auto-load cached vectors when the user opens the Vector tab for a project that has media + segments
    effect(() => {
      const tab = this.store.inspectorTab();
      const project = this.store.activeProject();
      const media = this.store.activeMedia();
      const existing = this.store.activeVoiceVectorMap();
      const loading = this.store.voiceVectorLoading();

      if (tab !== 'vectors' || !media?.localFilePath || project.segments.length === 0) {
        return;
      }

      const key = `${project.id}:${media.localFilePath}:${project.segments.length}`;
      if (!existing && !loading && this.autoLoadedProjectKey !== key) {
        this.autoLoadedProjectKey = key;
        this.store.loadVoiceVectors(false);
      }
    });
  }

  private toSvgX(nx: number): number {
    return PAD + ((nx + 1) / 2) * (VIEW_W - PAD * 2);
  }

  private toSvgY(ny: number): number {
    return PAD + ((1 - ny) / 2) * (VIEW_H - PAD * 2);
  }

  onPointClick(rp: RenderedVectorPoint, event: MouseEvent): void {
    event.stopPropagation();
    if (this.didDrag) return;
    this.store.jumpToSegmentAndPlay(rp.point.segmentId, this.jumpToSubtitleOnClick());
  }

  toggleIsolateGroup(key: string): void {
    const next = this.isolatedGroup() === key ? null : key;
    this.isolatedGroup.set(next);
    if (next) {
      const info = this.selectedGroupInfo();
      if (info) {
        this.editGroupName.set(info.topSpeaker);
        this.editGroupVoice.set(info.topVoice);
      }
      const firstCand = this.mergeCandidates()[0];
      this.mergeTargetKey.set(firstCand?.key ?? '');
    } else {
      this.mergeTargetKey.set('');
    }
  }

  @HostListener('window:keydown', ['$event'])
  onKeyDown(event: KeyboardEvent): void {
    if (this.store.inspectorTab() !== 'vectors' || this.store.rightPanelCollapsed()) return;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      if (this.store.canUndoVectorEdit()) {
        event.preventDefault();
        this.undoLastEdit();
      }
    }
  }

  undoLastEdit(): void {
    if (this.store.undoVectorEdit()) {
      this.isolatedGroup.set(null);
      this.mergeTargetKey.set('');
    }
  }

  mergeSelectedIntoTarget(): void {
    const grp = this.selectedGroupInfo();
    const targetKey = this.mergeTargetKey();
    if (!grp || !targetKey) return;
    const target = this.mergeCandidates().find((c) => c.key === targetKey);
    if (!target) return;

    this.store.pushVectorUndoSnapshot(this.i18n.instant('voiceMap.feedback.merged', { source: grp.label, target: target.label }));
    this.store.updateSegmentsBatch(grp.segmentIds, {
      speaker: target.topSpeaker,
      voice: target.topVoice
    });
    this.store.mergeVoiceVectorClusters(grp.clusterIds, target.primaryClusterId);

    // Focus the target group after merge
    this.isolatedGroup.set(target.key);
    this.editGroupName.set(target.topSpeaker);
    this.editGroupVoice.set(target.topVoice);
    const nextCand = this.mergeCandidates()[0];
    this.mergeTargetKey.set(nextCand?.key ?? '');
  }

  applyGroupRename(): void {
    const info = this.selectedGroupInfo();
    const trimmed = this.editGroupName().trim();
    if (!info || !trimmed) return;
    this.store.pushVectorUndoSnapshot(this.i18n.instant('voiceMap.feedback.renamed', { source: info.label, target: trimmed }));
    this.store.updateSegmentsBatch(info.segmentIds, {
      speaker: trimmed,
      voice: this.editGroupVoice()
    });
    if (this.effectiveColorBy() === 'speaker') {
      this.isolatedGroup.set(trimmed);
    }
  }

  onGroupVoiceChange(voice: string): void {
    this.editGroupVoice.set(voice);
    const info = this.selectedGroupInfo();
    if (!info) return;
    this.store.pushVectorUndoSnapshot(this.i18n.instant('voiceMap.feedback.voiceChanged', { name: info.label }));
    this.store.updateSegmentsBatch(info.segmentIds, { voice });
  }

  onReassignPoint(rp: RenderedVectorPoint, targetKey: string): void {
    if (!targetKey || targetKey === rp.groupKey) return;
    const target = this.reassignTargets().find((t) => t.key === targetKey);
    if (!target) return;

    this.store.pushVectorUndoSnapshot(this.i18n.instant('voiceMap.feedback.moveLine', { index: rp.index, name: target.topSpeaker }));
    this.store.updateSegment(rp.point.segmentId, {
      speaker: target.topSpeaker,
      voice: target.topVoice
    });
    this.store.reassignVoiceVectorPoint(rp.point.segmentId, target.primaryClusterId);
    this.store.statusMessage.set(
      this.i18n.instant('voiceMap.feedback.lineMoved', { index: rp.index, name: target.topSpeaker, voice: target.topVoice })
    );
  }

  isDimmed(groupKey: string): boolean {
    const iso = this.isolatedGroup();
    return iso !== null && iso !== groupKey;
  }

  zoomBy(factor: number): void {
    const next = Math.max(0.6, Math.min(6, this.zoom() * factor));
    const cx = VIEW_W / 2;
    const cy = VIEW_H / 2;
    const ratio = next / this.zoom();
    this.panX.set(cx - (cx - this.panX()) * ratio);
    this.panY.set(cy - (cy - this.panY()) * ratio);
    this.zoom.set(next);
  }

  resetView(): void {
    this.zoom.set(1);
    this.panX.set(0);
    this.panY.set(0);
    this.isolatedGroup.set(null);
  }

  onWheel(event: WheelEvent): void {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.18 : 1 / 1.18;
    this.zoomBy(factor);
  }

  onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    this.isPanning = true;
    this.didDrag = false;
    this.panStartClientX = event.clientX;
    this.panStartClientY = event.clientY;
    this.panOriginX = this.panX();
    this.panOriginY = this.panY();
  }

  onPointerMove(event: PointerEvent): void {
    if (!this.isPanning) return;
    const dx = event.clientX - this.panStartClientX;
    const dy = event.clientY - this.panStartClientY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      this.didDrag = true;
    }
    this.panX.set(this.panOriginX + dx);
    this.panY.set(this.panOriginY + dy);
  }

  onPointerUp(): void {
    this.isPanning = false;
    setTimeout(() => {
      this.didDrag = false;
    }, 0);
  }

  formatPct(sim: number): string {
    return `${Math.round(Math.max(0, Math.min(1, sim)) * 100)}%`;
  }

  onThresholdInput(event: Event): void {
    const val = parseFloat((event.target as HTMLInputElement).value);
    if (Number.isFinite(val)) {
      this.store.voiceVectorThreshold.set(Math.round(val * 100) / 100);
    }
  }

  onThresholdCommit(): void {
    this.store.loadVoiceVectors(false);
  }
}
