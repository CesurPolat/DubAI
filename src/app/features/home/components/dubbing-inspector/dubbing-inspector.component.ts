import { I18nService } from '../../../../core/services/i18n.service';
import { TranslatePipe } from '@ngx-translate/core';
import { Component, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matChevronLeft,
  matChevronRight,
  matClose,
  matDelete,
  matExpandMore,
  matHub,
  matMovie,
  matMyLocation,
  matRecordVoiceOver,
  matSearch,
  matSubtitles
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { ElectronBridgeService } from '../../../../core/services/electron-bridge.service';
import type { LlmTraceEntry, LlmTraceStage } from '../../../../../../electron/services/llm-trace.service';
import type { WikiSearchHit } from '../../../../../../electron/services/series-brain.service';
import {
  AI_VOICES,
  SegmentStatus,
  formatShortTime,
  isKeepOriginalText
} from '../../../../core/models/workspace.models';
import { VoiceVectorMapComponent } from '../voice-vector-map/voice-vector-map.component';

@Component({
  selector: 'app-dubbing-inspector',
  standalone: true,
  imports: [TranslatePipe, CommonModule, FormsModule, NgIcon, VoiceVectorMapComponent],
  providers: [
    provideIcons({
      matAdd,
      matChevronLeft,
      matChevronRight,
      matClose,
      matDelete,
      matExpandMore,
      matHub,
      matMovie,
      matMyLocation,
      matRecordVoiceOver,
      matSearch,
      matSubtitles
    })
  ],
  templateUrl: './dubbing-inspector.component.html'
})
export class DubbingInspectorComponent {
  private readonly i18n = inject(I18nService);
  readonly store = inject(WorkspaceStoreService);
  private readonly bridge = inject(ElectronBridgeService);
  readonly voices = AI_VOICES;
  readonly formatShortTime = formatShortTime;
  readonly isKeepOriginalText = isKeepOriginalText;

  // LLM & RAG Trace Inspector Modal State
  readonly traceModalOpen = signal<boolean>(false);
  readonly traceLoading = signal<boolean>(false);
  readonly traceSegmentId = signal<string | null>(null);
  readonly traceSpeakerReason = computed(() => {
    const id = this.traceSegmentId();
    return id ? this.store.activeProject().segments.find((seg) => seg.id === id)?.speakerReason : undefined;
  });
  readonly traceSegmentIndex = signal<number | null>(null);
  readonly traceStageFilter = signal<'all' | LlmTraceStage>('all');
  readonly traceEntries = signal<LlmTraceEntry[]>([]);
  readonly selectedTraceId = signal<string | null>(null);
  readonly selectedTrace = computed<LlmTraceEntry | null>(() => {
    const list = this.traceEntries();
    if (list.length === 0) return null;
    const sel = this.selectedTraceId();
    return list.find((t) => t.id === sel) ?? list[0];
  });

  readonly followPlayhead = signal<boolean>(true);
  readonly searchQuery = signal<string>('');
  readonly speakerFilter = signal<string>('all');
  readonly statusFilter = signal<
    'all' | SegmentStatus | 'ducked' | 'overlapping' | 'tight' | 'clipped'
  >('all');
  readonly activePlayheadId = computed(() => this.store.activeSegmentAtPlayhead()?.id ?? null);
  readonly clippedCount = computed(
    () => this.store.activeProject().segments.filter((s) => s.dubFit?.status === 'clipped').length
  );
  readonly segmentsScroll = viewChild<ElementRef<HTMLDivElement>>('segmentsScroll');

  readonly overlappingIds = computed<Set<string>>(() => {
    const segs = [...this.store.activeProject().segments].sort(
      (a, b) => a.start - b.start || a.end - b.end
    );
    const ids = new Set<string>();
    for (let i = 0; i < segs.length - 1; i++) {
      const a = segs[i];
      for (let j = i + 1; j < segs.length; j++) {
        const b = segs[j];
        if (b.start >= a.end - 0.05) break;
        ids.add(a.id);
        ids.add(b.id);
      }
    }
    return ids;
  });

  readonly speakerOptions = computed(() => {
    const counts = new Map<string, number>();
    for (const seg of this.store.activeProject().segments) {
      const name = (seg.speaker || '').trim();
      if (!name) continue;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);
  });

  // Searchable Speaker Combobox State (DUB-24)
  readonly speakerDropdownOpen = signal<boolean>(false);
  readonly speakerDraft = signal<string>('');
  readonly speakerQueryDirty = signal<boolean>(false);
  private readonly seriesCharactersCache = signal<Record<string, WikiSearchHit[]>>({});
  private readonly seriesCharactersLoading = new Set<string>();
  private readonly voiceByIdMap = new Map(AI_VOICES.map((v) => [v.id.toLowerCase(), v]));

  readonly episodeSpeakerSummaries = computed(() => {
    const map = new Map<
      string,
      { name: string; count: number; voiceCounts: Map<string, number> }
    >();
    for (const seg of this.store.activeProject().segments) {
      const rawName = (seg.speaker || '').trim();
      if (!rawName) continue;
      const key = rawName.toLowerCase();
      let entry = map.get(key);
      if (!entry) {
        entry = { name: rawName, count: 0, voiceCounts: new Map<string, number>() };
        map.set(key, entry);
      }
      entry.count += 1;
      const v = (seg.voice || '').trim();
      if (v) {
        entry.voiceCounts.set(v, (entry.voiceCounts.get(v) || 0) + 1);
      }
    }
    return Array.from(map.values())
      .map((entry) => {
        let topVoice: string | null = null;
        let topCount = 0;
        for (const [v, c] of entry.voiceCounts.entries()) {
          if (c > topCount) {
            topVoice = v;
            topCount = c;
          }
        }
        return { name: entry.name, count: entry.count, voice: topVoice };
      })
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  });

  readonly seriesCharactersForActiveProject = computed<WikiSearchHit[]>(() => {
    const sid = this.store.activeProject().seriesId;
    if (!sid) return [];
    return this.seriesCharactersCache()[sid] ?? [];
  });

  readonly filteredEpisodeSpeakers = computed(() => {
    const all = this.episodeSpeakerSummaries();
    if (!this.speakerQueryDirty()) return all;
    const q = this.speakerDraft().trim().toLowerCase();
    if (!q) return all;
    return all.filter((s) => s.name.toLowerCase().includes(q));
  });

  readonly filteredSeriesCharacters = computed(() => {
    const episodeSet = new Set(
      this.episodeSpeakerSummaries().map((s) => s.name.trim().toLowerCase())
    );
    const available = this.seriesCharactersForActiveProject().filter(
      (c) => c.title.trim() && !episodeSet.has(c.title.trim().toLowerCase())
    );
    if (!this.speakerQueryDirty()) return available;
    const q = this.speakerDraft().trim().toLowerCase();
    if (!q) return available;
    return available.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        c.aliases.some((a) => a.toLowerCase().includes(q))
    );
  });

  readonly speakerExactMatchExists = computed(() => {
    const q = this.speakerDraft().trim().toLowerCase();
    if (!q) return true;
    if (this.episodeSpeakerSummaries().some((s) => s.name.toLowerCase() === q)) return true;
    if (this.seriesCharactersForActiveProject().some((c) => c.title.trim().toLowerCase() === q)) {
      return true;
    }
    return false;
  });

  readonly filteredSegments = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const sp = this.speakerFilter();
    const st = this.statusFilter();
    const all = this.store.activeProject().segments;
    const overlapSet = st === 'overlapping' ? this.overlappingIds() : null;

    return all
      .map((seg, idx) => ({ seg, idx }))
      .filter(({ seg }) => {
        if (sp !== 'all' && (seg.speaker || '').trim() !== sp) return false;
        if (st === 'ducked') {
          if ((seg.volume ?? 1) >= 0.98) return false;
        } else if (st === 'overlapping') {
          if (!overlapSet?.has(seg.id)) return false;
        } else if (st === 'tight') {
          if (seg.dubFit?.status !== 'sped' && seg.dubFit?.status !== 'clipped') return false;
        } else if (st === 'clipped') {
          if (seg.dubFit?.status !== 'clipped') return false;
        } else if (st !== 'all' && seg.status !== st) {
          return false;
        }
        if (q) {
          const hay = `${seg.speaker || ''} ${seg.translatedText || ''} ${seg.originalText || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  });

  formatVolumePct(vol?: number): string {
    const v = typeof vol === 'number' && Number.isFinite(vol) ? vol : 1;
    return `${Math.round(v * 100)}%`;
  }

  formatVolumeDb(vol?: number): string {
    const v = typeof vol === 'number' && Number.isFinite(vol) ? Math.max(0.05, vol) : 1;
    const db = 20 * Math.log10(v);
    if (Math.abs(db) < 0.1) return '0 dB';
    return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
  }

  isCustomVolume(vol?: number): boolean {
    return typeof vol === 'number' && Number.isFinite(vol) && Math.abs(vol - 1) > 0.02;
  }

  readonly hasActiveFilters = computed(
    () => Boolean(this.searchQuery().trim()) || this.speakerFilter() !== 'all' || this.statusFilter() !== 'all'
  );

  clearFilters(): void {
    this.searchQuery.set('');
    this.speakerFilter.set('all');
    this.statusFilter.set('all');
  }

  private lastScrolledId: string | null = null;

  constructor() {
    effect(() => {
      const follow = this.followPlayhead();
      const activeId = this.activePlayheadId();
      const tab = this.store.inspectorTab();
      const collapsed = this.store.rightPanelCollapsed();
      const scrollEl = this.segmentsScroll()?.nativeElement;

      if (!follow || !activeId || tab !== 'segments' || collapsed || !scrollEl) {
        return;
      }

      if (activeId === this.lastScrolledId) {
        return;
      }

      // Do not hijack scroll if user is actively typing inside the inspector
      const focused = document.activeElement as HTMLElement | null;
      if (
        focused &&
        scrollEl.contains(focused) &&
        (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA' || focused.tagName === 'SELECT')
      ) {
        return;
      }

      this.lastScrolledId = activeId;
      this.scrollSegmentIntoView(scrollEl, activeId);
    });

    // When returning to Segments tab with a selected segment (e.g. clicked from Voice Vector Map), scroll directly to it
    effect(() => {
      const tab = this.store.inspectorTab();
      const selectedId = this.store.selectedSegmentId();
      const collapsed = this.store.rightPanelCollapsed();
      const scrollEl = this.segmentsScroll()?.nativeElement;

      if (tab !== 'segments' || !selectedId || collapsed || !scrollEl) {
        return;
      }

      this.scrollSegmentIntoView(scrollEl, selectedId);
    });

    // Fetch & cache Series Brain wiki characters when activeProject.seriesId changes
    effect(() => {
      const sid = this.store.activeProject().seriesId;
      if (!sid) return;
      if (this.seriesCharactersCache()[sid] || this.seriesCharactersLoading.has(sid)) return;
      this.seriesCharactersLoading.add(sid);
      void this.bridge
        .seriesSearchWiki(sid, '', 'character', 100)
        .then((hits) => {
          this.seriesCharactersCache.update((prev) => ({ ...prev, [sid]: hits }));
        })
        .catch(() => {
          // Ignore transient wiki fetch errors; user can still type freely
        })
        .finally(() => {
          this.seriesCharactersLoading.delete(sid);
        });
    });

    // Close any open speaker combobox and reset draft/query when selectedSegmentId changes
    effect(() => {
      const selectedId = this.store.selectedSegmentId();
      const seg = selectedId
        ? this.store.activeProject().segments.find((s) => s.id === selectedId)
        : undefined;
      this.speakerDropdownOpen.set(false);
      this.speakerQueryDirty.set(false);
      this.speakerDraft.set(seg?.speaker ?? '');
    });
  }

  openSpeakerDropdown(currentSpeaker: string): void {
    if (!this.speakerDropdownOpen()) {
      this.speakerDraft.set(currentSpeaker || '');
      this.speakerQueryDirty.set(false);
      this.speakerDropdownOpen.set(true);
    }
  }

  toggleSpeakerDropdown(currentSpeaker: string, inputEl: HTMLInputElement): void {
    if (this.speakerDropdownOpen()) {
      this.speakerDropdownOpen.set(false);
      this.speakerQueryDirty.set(false);
    } else {
      this.openSpeakerDropdown(currentSpeaker);
      inputEl.focus();
    }
  }

  onSpeakerDraftChange(value: string): void {
    this.speakerDraft.set(value);
    this.speakerQueryDirty.set(true);
    if (!this.speakerDropdownOpen()) {
      this.speakerDropdownOpen.set(true);
    }
  }

  selectEpisodeSpeaker(segId: string, option: { name: string; voice: string | null }): void {
    const patch: { speaker: string; voice?: string } = { speaker: option.name };
    if (option.voice) {
      patch.voice = option.voice;
    }
    this.store.updateSegment(segId, patch);
    this.speakerDraft.set(option.name);
    this.speakerQueryDirty.set(false);
    this.speakerDropdownOpen.set(false);
  }

  selectSeriesCharacter(segId: string, char: WikiSearchHit): void {
    const canonicalName = char.title.trim();
    const patch: { speaker: string; voice?: string } = { speaker: canonicalName };
    const prefVoice = (char as WikiSearchHit & { preferredVoice?: string }).preferredVoice?.trim();
    if (prefVoice) {
      const matchedVoice = this.voiceByIdMap.get(prefVoice.toLowerCase());
      if (matchedVoice) {
        patch.voice = matchedVoice.id;
      }
    }
    this.store.updateSegment(segId, patch);
    this.speakerDraft.set(canonicalName);
    this.speakerQueryDirty.set(false);
    this.speakerDropdownOpen.set(false);
  }

  commitNewSpeaker(segId: string, rawName: string): void {
    const name = rawName.trim();
    this.store.updateSegment(segId, { speaker: name });
    this.speakerDraft.set(name);
    this.speakerQueryDirty.set(false);
    this.speakerDropdownOpen.set(false);
  }

  onSpeakerBlur(segId: string): void {
    if (!this.speakerDropdownOpen()) return;
    if (this.speakerQueryDirty()) {
      this.commitNewSpeaker(segId, this.speakerDraft());
      return;
    }
    this.speakerDropdownOpen.set(false);
  }

  onSpeakerKeydown(event: KeyboardEvent, segId: string, currentSpeaker: string): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.speakerDropdownOpen.set(false);
      this.speakerQueryDirty.set(false);
      this.speakerDraft.set(currentSpeaker || '');
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const q = this.speakerDraft().trim().toLowerCase();
      const epList = this.filteredEpisodeSpeakers();
      const srList = this.filteredSeriesCharacters();

      const exactEp = epList.find((s) => s.name.toLowerCase() === q);
      if (exactEp) {
        this.selectEpisodeSpeaker(segId, exactEp);
        return;
      }
      const exactSr = srList.find((c) => c.title.trim().toLowerCase() === q);
      if (exactSr) {
        this.selectSeriesCharacter(segId, exactSr);
        return;
      }
      if (epList.length > 0) {
        this.selectEpisodeSpeaker(segId, epList[0]);
        return;
      }
      if (srList.length > 0) {
        this.selectSeriesCharacter(segId, srList[0]);
        return;
      }
      this.commitNewSpeaker(segId, this.speakerDraft());
    }
  }

  toggleFollowPlayhead(): void {
    const next = !this.followPlayhead();
    this.followPlayhead.set(next);
    if (next) {
      this.lastScrolledId = null;
      const activeId = this.activePlayheadId();
      const scrollEl = this.segmentsScroll()?.nativeElement;
      if (activeId && scrollEl) {
        this.lastScrolledId = activeId;
        this.scrollSegmentIntoView(scrollEl, activeId);
      }
    }
  }

  private scrollSegmentIntoView(scrollEl: HTMLDivElement, segmentId: string): void {
    requestAnimationFrame(() => {
      const card = scrollEl.querySelector<HTMLElement>(`[data-segment-id="${CSS.escape(segmentId)}"]`);
      if (!card) return;
      const containerRect = scrollEl.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const offsetTop = cardRect.top - containerRect.top + scrollEl.scrollTop;
      const targetTop = Math.max(0, offsetTop - containerRect.height / 2 + cardRect.height / 2);
      scrollEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    });
  }

  isPartialDubbing(segmentId: string): boolean {
    return this.store.partialDubbingSegmentIds().has(segmentId);
  }

  speakerTranslatedCount(speaker: string): number {
    const key = (speaker || '').trim().toLowerCase();
    if (!key) return 0;
    return this.store
      .activeProject()
      .segments.filter(
        (s) =>
          (s.speaker || '').trim().toLowerCase() === key &&
          s.translatedText.trim().length > 0 &&
          !isKeepOriginalText(s.translatedText)
      ).length;
  }

  formatFileSize(bytes?: number): string {
    if (!bytes) return '—';
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(1)} MB`;
  }

  async openTraceInspector(segmentId?: string, segmentIndex?: number): Promise<void> {
    this.traceSegmentId.set(segmentId ?? null);
    this.traceSegmentIndex.set(segmentIndex ?? null);
    this.traceStageFilter.set('all');
    this.traceModalOpen.set(true);
    await this.loadTraces();
  }

  closeTraceInspector(): void {
    this.traceModalOpen.set(false);
  }

  async setTraceStageFilter(stage: 'all' | LlmTraceStage): Promise<void> {
    this.traceStageFilter.set(stage);
    await this.loadTraces();
  }

  async loadTraces(): Promise<void> {
    const projectId = this.store.activeProject().id;
    this.traceLoading.set(true);
    try {
      const stage = this.traceStageFilter();
      const rows = await this.bridge.llmTraceQuery({
        projectId,
        segmentId: this.traceSegmentId() || undefined,
        stage: stage === 'all' ? undefined : stage,
        limit: 40
      });
      this.traceEntries.set(rows);
      this.selectedTraceId.set(rows[0]?.id ?? null);
    } finally {
      this.traceLoading.set(false);
    }
  }

  async clearProjectTraces(): Promise<void> {
    const projectId = this.store.activeProject().id;
    await this.bridge.llmTraceClear(projectId);
    this.traceEntries.set([]);
    this.selectedTraceId.set(null);
  }

  stageLabel(stage: LlmTraceStage): string {
    switch (stage) {
      case 'translate':
        return this.i18n.instant('inspector.traceLabels.translate');
      case 'analyze':
        return this.i18n.instant('inspector.traceLabels.analyze');
      case 'shorten':
        return this.i18n.instant('inspector.traceLabels.shorten');
      case 'combined':
        return this.i18n.instant('inspector.traceLabels.combined');
      case 'decision':
        return this.i18n.instant('inspector.traceLabels.decision');
    }
  }

  ragModeLabel(mode?: string): string {
    switch (mode) {
      case 'hybrid':
        return this.i18n.instant('inspector.traceLabels.hybrid');
      case 'bm25':
        return this.i18n.instant('inspector.traceLabels.bm25');
      case 'wiki-chapter':
        return this.i18n.instant('inspector.traceLabels.wiki');
      case 'episode-span':
        return this.i18n.instant('inspector.traceLabels.span');
      case 'cache-hit':
        return this.i18n.instant('inspector.traceLabels.cache');
      case 'no-hit':
        return this.i18n.instant('inspector.traceLabels.noHit');
      default:
        return this.i18n.instant('inspector.traceLabels.noSeries');
    }
  }

  formatTraceTime(ts: number): string {
    try {
      return new Date(ts).toLocaleTimeString(this.i18n.lang(), {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });
    } catch {
      return '';
    }
  }

  formatTraceOutputForSegment(trace: LlmTraceEntry): string | null {
    const segId = this.traceSegmentId();
    if (!segId || !trace.savedOutputs || !(segId in trace.savedOutputs)) return null;
    const val = trace.savedOutputs[segId];
    if (typeof val === 'string') return val;
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }

  formatCost(cost?: number): string {
    if (typeof cost !== 'number' || !Number.isFinite(cost)) return '—';
    if (cost === 0) return '$0';
    return `$${cost < 0.01 ? cost.toFixed(5) : cost.toFixed(4)}`;
  }
}
