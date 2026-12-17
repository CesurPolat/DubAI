import { Injectable, inject, signal } from '@angular/core';
import type { OpenRouterCreditsSummary } from '../../../../electron/services/manga.service';
import type {
  GlobalUsageSummary,
  UsageQueryFilter
} from '../../../../electron/services/usage-ledger.service';
import { ElectronBridgeService } from './electron-bridge.service';

@Injectable({
  providedIn: 'root'
})
export class UsageStoreService {
  private readonly bridge = inject(ElectronBridgeService);

  readonly globalSummary = signal<GlobalUsageSummary | null>(null);
  readonly projectSummary = signal<GlobalUsageSummary | null>(null);
  readonly activeProjectId = signal<string | undefined>(undefined);
  readonly credits = signal<OpenRouterCreditsSummary | null>(null);
  readonly isLoadingCredits = signal<boolean>(false);

  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    if (this.bridge.isElectron) {
      void this.refreshSummaries();
      void this.refreshCredits();
      this.bridge.onUsageUpdated(() => {
        if (this.refreshTimer) clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => {
          void this.refreshSummaries();
        }, 180);
      });
    }
  }

  setProjectContext(projectId?: string): void {
    const normalized = (projectId || '').trim() || undefined;
    if (this.activeProjectId() === normalized) return;
    this.activeProjectId.set(normalized);
    void this.refreshSummaries();
  }

  async refreshSummaries(): Promise<void> {
    if (!this.bridge.isElectron) return;
    const pid = this.activeProjectId();
    const [globalRes, projRes] = await Promise.all([
      this.bridge.usageGetSummary(),
      pid ? this.bridge.usageGetSummary({ projectId: pid }) : Promise.resolve(null)
    ]);
    if (globalRes) this.globalSummary.set(globalRes);
    this.projectSummary.set(projRes);
  }

  async refreshCredits(): Promise<void> {
    if (!this.bridge.isElectron || this.isLoadingCredits()) return;
    this.isLoadingCredits.set(true);
    try {
      const res = await this.bridge.usageGetCredits();
      if (res) this.credits.set(res);
    } finally {
      this.isLoadingCredits.set(false);
    }
  }

  async refreshAll(): Promise<void> {
    await Promise.all([this.refreshSummaries(), this.refreshCredits()]);
  }

  async clearUsage(filter?: UsageQueryFilter): Promise<void> {
    if (!this.bridge.isElectron) return;
    await this.bridge.usageClear(filter);
    await this.refreshSummaries();
  }
}
