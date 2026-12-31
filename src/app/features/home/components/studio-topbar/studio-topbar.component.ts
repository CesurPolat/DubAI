import { I18nService } from '../../../../core/services/i18n.service';
import { TranslatePipe } from '@ngx-translate/core';
import { Component, HostListener, NgZone, OnDestroy, OnInit, computed, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matBuild,
  matCheck,
  matClose,
  matDelete,
  matDownload,
  matEdit,
  matExpandMore,
  matFolderOpen,
  matGraphicEq,
  matHub,
  matPalette,
  matPause,
  matPlayArrow,
  matRecordVoiceOver,
  matSettings,
  matSubtitles,
  matUploadFile
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import { SeriesBrainStoreService } from '../../../../core/services/series-brain-store.service';
import { ElectronBridgeService } from '../../../../core/services/electron-bridge.service';
import { LANGUAGE_OPTIONS } from '../../../../core/models/workspace.models';
import { UsagePillComponent } from '../../../../shared/components/usage-pill/usage-pill.component';
import { PipelineDrawerComponent } from '../../../subtitle-editor/pipeline-drawer.component';
import type { McpServerStatus } from '../../../../../../electron/services/mcp-server.service';
import type { StudioActionCostEstimate } from '../../../../../../electron/services/dubbing.service';
import type {
  EpisodeSharedContext,
  WikiEpisodeBlueprint
} from '../../../../../../electron/services/series-brain.service';

@Component({
  selector: 'app-studio-topbar',
  standalone: true,
  imports: [TranslatePipe, CommonModule, FormsModule, RouterLink, NgIcon, UsagePillComponent, PipelineDrawerComponent],
  providers: [
    provideIcons({
      matAdd,
      matBuild,
      matCheck,
      matClose,
      matDelete,
      matDownload,
      matEdit,
      matExpandMore,
      matFolderOpen,
      matGraphicEq,
      matHub,
      matPalette,
      matPause,
      matPlayArrow,
      matRecordVoiceOver,
      matSettings,
      matSubtitles,
      matUploadFile
    })
  ],
  templateUrl: './studio-topbar.component.html'
})
export class StudioTopbarComponent implements OnInit, OnDestroy {
  private readonly i18n = inject(I18nService);
  readonly store = inject(WorkspaceStoreService);
  readonly seriesBrain = inject(SeriesBrainStoreService);
  private readonly bridge = inject(ElectronBridgeService);
  private readonly zone = inject(NgZone);
  readonly languages = LANGUAGE_OPTIONS;

  readonly mcpStatus = signal<McpServerStatus | null>(null);
  readonly mcpCopied = signal<boolean>(false);
  readonly projectMenuOpen = signal<boolean>(false);
  readonly toolboxMenuOpen = signal(false);
  readonly exportMenuOpen = signal<boolean>(false);
  readonly creatingProject = signal<boolean>(false);
  readonly renamingProjectId = signal<string | null>(null);
  readonly pendingCostAction = signal<'translate' | 'analyze' | 'dub' | null>(null);
  readonly costEstimateLoading = signal<boolean>(false);
  readonly costEstimate = signal<StudioActionCostEstimate | null>(null);
  readonly wikiEpisodes = signal<WikiEpisodeBlueprint[]>([]);
  readonly cachedEpisodeCtx = signal<EpisodeSharedContext | null>(null);
  newProjectName = '';
  renameProjectValue = '';

  constructor() {
    effect(() => {
      const project = this.store.activeProject();
      const sid = project.seriesId;
      const pid = project.id;
      if (!sid) {
        this.wikiEpisodes.set([]);
        this.cachedEpisodeCtx.set(null);
        return;
      }
      void this.bridge.seriesListWikiEpisodes(sid).then((eps) => {
        if (this.store.activeProject().seriesId === sid) {
          this.wikiEpisodes.set(eps);
        }
      });
      void this.bridge.seriesGetCachedEpisodeContext(pid).then((ctx) => {
        if (this.store.activeProject().id === pid) {
          this.cachedEpisodeCtx.set(ctx);
        }
      });
    });
  }

  readonly linkedSeriesName = computed(() => {
    const sid = this.store.activeProject().seriesId;
    if (!sid) return null;
    return this.seriesBrain.seriesList().find((s) => s.id === sid)?.name ?? null;
  });

  readonly isUvrReady = computed(() => Boolean(this.store.activeMedia()?.instrumentalUrl));
  readonly maintenanceDisabled = computed(() =>
    this.store.jobState().running || Boolean(this.store.runningUnifiedPipeline()) || this.snapping()
  );
  readonly canSnap = computed(() =>
    Boolean(this.store.activeMedia()?.vocalPath) && this.store.activeProject().segments.length > 0
  );
  readonly livePipeline = computed(() => {
    const pipeline = this.store.runningUnifiedPipeline();
    if (!pipeline) return null;

    const job = this.store.jobState();
    const progress = pipeline.stageProgress;
    const percent = job.running && job.projectId === pipeline.projectId ? job.progress : progress?.percent ?? job.progress;
    return {
      projectId: pipeline.projectId,
      projectName: this.projectName(pipeline.projectId),
      stage: pipeline.uvrStatus === 'running' ? 'uvr' : pipeline.currentStage,
      detail: progress?.detail || (job.running ? job.label : ''),
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      pauseRequested: pipeline.pauseRequested
    };
  });
  readonly jobProjectName = computed(() => this.projectName(this.store.jobState().projectId));

  private readonly snapping = signal(false);

  private projectName(projectId?: string): string {
    return this.store.projects().find((project) => project.id === projectId)?.name ?? this.store.activeProject().name;
  }

  openRunningPipeline(drawer: PipelineDrawerComponent, projectId: string): void {
    if (this.store.activeProjectId() !== projectId) this.selectProject(projectId);
    drawer.open();
  }

  async snapVocalSubtitles(): Promise<void> {
    if (this.maintenanceDisabled() || !this.canSnap()) return;
    this.toolboxMenuOpen.set(false);
    this.snapping.set(true);
    try {
      await this.store.snapSegmentsToVocal();
    } finally {
      this.snapping.set(false);
    }
  }

  private costRequestId = 0;
  private unsubMcpStatus?: () => void;

  ngOnInit(): void {
    void this.seriesBrain.refreshList(false);
    void this.bridge.mcpGetStatus().then((status) => {
      if (status) this.mcpStatus.set(status);
    });
    this.unsubMcpStatus = this.bridge.onMcpStatus((status) => {
      this.zone.run(() => this.mcpStatus.set(status));
    });
  }

  ngOnDestroy(): void {
    this.unsubMcpStatus?.();
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.projectMenuOpen()) this.projectMenuOpen.set(false);
    if (this.exportMenuOpen()) this.exportMenuOpen.set(false);
    if (this.toolboxMenuOpen()) this.toolboxMenuOpen.set(false);
    if (this.pendingCostAction()) this.closeCostConfirm();
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.projectMenuOpen.set(false);
    this.exportMenuOpen.set(false);
    this.toolboxMenuOpen.set(false);
    this.creatingProject.set(false);
    this.renamingProjectId.set(null);
    this.closeCostConfirm();
  }

  toggleProjectMenu(event: Event): void {
    event.stopPropagation();
    this.exportMenuOpen.set(false);
    this.toolboxMenuOpen.set(false);
    this.closeCostConfirm();
    this.projectMenuOpen.set(!this.projectMenuOpen());
  }

  toggleExportMenu(event: Event): void {
    event.stopPropagation();
    this.projectMenuOpen.set(false);
    this.toolboxMenuOpen.set(false);
    this.closeCostConfirm();
    this.exportMenuOpen.set(!this.exportMenuOpen());
  }

  toggleToolboxMenu(event: Event): void {
    event.stopPropagation();
    this.projectMenuOpen.set(false);
    this.exportMenuOpen.set(false);
    this.closeCostConfirm();
    this.toolboxMenuOpen.update((open) => !open);
  }

  selectProject(projectId: string): void {
    this.store.selectProject(projectId);
    this.projectMenuOpen.set(false);
  }

  startNewProject(event: Event): void {
    event.stopPropagation();
    this.renamingProjectId.set(null);
    this.creatingProject.set(true);
    this.newProjectName = '';
  }

  confirmNewProject(): void {
    const trimmed = this.newProjectName.trim();
    if (trimmed) {
      this.store.createProject(trimmed);
    }
    this.creatingProject.set(false);
    this.newProjectName = '';
  }

  startRenameProject(event: Event, projectId: string, currentName: string): void {
    event.stopPropagation();
    this.creatingProject.set(false);
    this.renamingProjectId.set(projectId);
    this.renameProjectValue = currentName;
  }

  confirmRenameProject(projectId: string): void {
    const trimmed = this.renameProjectValue.trim();
    if (trimmed) {
      this.store.renameProject(projectId, trimmed);
    }
    this.renamingProjectId.set(null);
    this.renameProjectValue = '';
  }

  onDeleteProject(event: Event, projectId: string): void {
    event.stopPropagation();
    this.store.deleteProject(projectId);
  }

  onOpenProjectFolder(event: Event, projectId?: string): void {
    event.stopPropagation();
    this.store.openProjectFolder(projectId);
  }

  onSourceLangChange(sourceLang: string): void {
    this.store.updateActiveProjectMeta({ sourceLang });
  }

  onTargetLangChange(targetLang: string): void {
    this.store.updateActiveProjectMeta({ targetLang });
  }

  async openCostConfirm(mode: 'translate' | 'analyze' | 'dub', event: Event): Promise<void> {
    event.stopPropagation();
    this.projectMenuOpen.set(false);
    this.exportMenuOpen.set(false);

    this.toolboxMenuOpen.set(false);
    if (this.maintenanceDisabled()) return;

    if (this.pendingCostAction() === mode) {
      this.closeCostConfirm();
      return;
    }

    const project = this.store.activeProject();
    if (!project.segments.length) {
      void this.store.runStudioAction(mode);
      return;
    }

    const requestId = ++this.costRequestId;
    this.pendingCostAction.set(mode);
    this.costEstimate.set(null);
    this.costEstimateLoading.set(true);

    try {
      const est = await this.bridge.estimateStudioActionCost({
        mode,
        projectId: project.id,
        hasSeriesContext: Boolean(project.seriesId),
        seriesId: project.seriesId,
        episodeKey: project.episodeKey,
        segments: project.segments.map((s) => ({
          id: s.id,
          start: s.start,
          end: s.end,
          originalText: s.originalText,
          translatedText: s.translatedText,
          speaker: s.speaker,
          voice: s.voice,
          speakingStyle: s.speakingStyle
        }))
      });
      if (this.costRequestId === requestId) {
        this.costEstimate.set(est);
      }
    } catch {
      if (this.costRequestId === requestId) {
        this.costEstimate.set(null);
      }
    } finally {
      if (this.costRequestId === requestId) {
        this.costEstimateLoading.set(false);
      }
    }
  }

  closeCostConfirm(): void {
    this.costRequestId++;
    this.pendingCostAction.set(null);
    this.costEstimate.set(null);
    this.costEstimateLoading.set(false);
  }

  confirmCostAction(event: Event): void {
    event.stopPropagation();
    const mode = this.pendingCostAction();
    this.closeCostConfirm();
    if (mode && !this.maintenanceDisabled()) {
      void this.store.runStudioAction(mode);
    }
  }

  formatEstimateUsd(val: number): string {
    if (!Number.isFinite(val) || val <= 0) return '$0.00';
    if (val < 0.001) return '<$0.001';
    if (val < 0.01) return `$${val.toFixed(4)}`;
    if (val < 1) return `$${val.toFixed(3)}`;
    return `$${val.toFixed(2)}`;
  }

  estimatePriceLabel(estimate: StudioActionCostEstimate): string {
    const details = estimate.priceDetails;
    if (estimate.isFree) return this.i18n.instant('topbar.pricingDetails.free');
    if (estimate.mode === 'dub' && details?.pricePerMillionChars !== undefined) {
      return this.i18n.instant('topbar.pricingDetails.tts', {
        price: details.pricePerMillionChars.toFixed(2),
        source: this.i18n.instant('topbar.pricingDetails.' + estimate.priceSource)
      });
    }
    if (details?.promptPricePerMillionTokens != null && details.completionPricePerMillionTokens != null) {
      return this.i18n.instant('topbar.pricingDetails.llmLive', {
        input: details.promptPricePerMillionTokens.toFixed(2),
        output: details.completionPricePerMillionTokens.toFixed(2)
      });
    }
    if (details?.historicalSampleCount !== undefined) {
      return this.i18n.instant('topbar.pricingDetails.llmHistorical', { count: details.historicalSampleCount });
    }
    const key = estimate.mode === 'dub' ? 'table' :
      estimate.provider === 'openai' ? 'openAi' : estimate.estimatedCostUsd > 0 ? 'table' : 'llmUnlisted';
    return this.i18n.instant('topbar.pricingDetails.' + key);
  }

  estimateWarning(estimate: StudioActionCostEstimate): string {
    if (estimate.insufficientCredits && estimate.remainingCreditsUsd !== null) {
      return this.i18n.instant('topbar.pricingDetails.balanceWarning', {
        balance: estimate.remainingCreditsUsd.toFixed(3)
      });
    }
    if (estimate.episodeContextTokens) {
      return this.i18n.instant('topbar.pricingDetails.contextWarning', {
        tokens: Math.round(estimate.episodeContextTokens / 1000)
      });
    }
    return estimate.isReasoningRisk ? this.i18n.instant('topbar.pricingDetails.reasoningWarning') : '';
  }

  actionTitle(mode: 'translate' | 'analyze' | 'dub'): string {
    if (mode === 'analyze') return this.i18n.instant('topbar.analyzeEstimate');
    if (mode === 'translate') return this.i18n.instant('topbar.translateEstimate');
    return this.i18n.instant('topbar.dubEstimate');
  }

  async copyMcpUrl(): Promise<void> {
    const url = this.mcpStatus()?.url;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      this.mcpCopied.set(true);
      setTimeout(() => this.mcpCopied.set(false), 1800);
    } catch {
      // Ignore clipboard error
    }
  }
}
