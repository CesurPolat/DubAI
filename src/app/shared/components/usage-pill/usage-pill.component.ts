import { I18nService } from '../../../core/services/i18n.service';
import { TranslatePipe } from '@ngx-translate/core';
import { Component, HostListener, computed, effect, inject, input, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matBolt,
  matClose,
  matDeleteOutline,
  matExpandMore,
  matPayments,
  matRefresh
} from '@ng-icons/material-icons/baseline';
import type {
  GlobalUsageSummary,
  UsageOperation,
  UsageUnitLabel
} from '../../../../../electron/services/usage-ledger.service';
import { UsageStoreService } from '../../../core/services/usage-store.service';

@Component({
  selector: 'app-usage-pill',
  standalone: true,
  imports: [TranslatePipe, CommonModule, NgIcon],
  providers: [
    provideIcons({
      matBolt,
      matClose,
      matDeleteOutline,
      matExpandMore,
      matPayments,
      matRefresh
    })
  ],
  templateUrl: './usage-pill.component.html'
})
export class UsagePillComponent {
  readonly i18n = inject(I18nService);
  readonly usage = inject(UsageStoreService);

  readonly projectId = input<string | undefined>(undefined);
  readonly projectName = input<string | undefined>(undefined);

  readonly panelOpen = signal<boolean>(false);
  readonly scope = signal<'project' | 'global'>('project');

  constructor() {
    effect(() => {
      const pid = this.projectId();
      this.usage.setProjectContext(pid);
      if (!pid && this.scope() === 'project') {
        this.scope.set('global');
      }
    });
  }

  readonly activeSummary = computed<GlobalUsageSummary | null>(() => {
    if (this.scope() === 'project' && this.projectId()) {
      return this.usage.projectSummary() ?? this.usage.globalSummary();
    }
    return this.usage.globalSummary();
  });

  readonly pillCostUsd = computed<number>(() => {
    const proj = this.projectId() ? this.usage.projectSummary() : null;
    if (proj && proj.totalRequests > 0) return proj.totalCostUsd;
    return this.usage.globalSummary()?.todayCostUsd ?? 0;
  });

  readonly pillCostIsEstimated = computed<boolean>(() => {
    const proj = this.projectId() ? this.usage.projectSummary() : null;
    if (proj && proj.totalRequests > 0) return proj.hasEstimated;
    return this.usage.globalSummary()?.hasEstimated ?? false;
  });

  readonly remainingBalance = computed<number | null>(() => {
    const cr = this.usage.credits();
    if (!cr?.ok) return null;
    return cr.keyLimitRemaining ?? cr.remainingCredits;
  });

  readonly hasHighReasoning = computed<boolean>(() => {
    return (this.activeSummary()?.highReasoningRequests ?? 0) > 0;
  });

  togglePanel(event: MouseEvent): void {
    event.stopPropagation();
    const next = !this.panelOpen();
    this.panelOpen.set(next);
    if (next) {
      void this.usage.refreshAll();
    }
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.panelOpen()) {
      this.panelOpen.set(false);
    }
  }

  opLabel(op: UsageOperation): string {
    return this.i18n.instant('shared.usagePill.operations.' + op);
  }

  unitLabel(unit: UsageUnitLabel): string {
    return this.i18n.instant('shared.usagePill.units.' + unit);
  }

  shortModel(model: string): string {
    if (!model) return '—';
    const parts = model.split('/');
    return parts.length > 1 ? parts.slice(1).join('/') : model;
  }

  formatUsd(val: number): string {
    if (!Number.isFinite(val) || val <= 0) return '$0.0000';
    if (val < 0.0001) return `$${val.toFixed(6)}`;
    if (val < 0.01) return `$${val.toFixed(4)}`;
    if (val < 1) return `$${val.toFixed(3)}`;
    return `$${val.toFixed(2)}`;
  }

  formatUnitCost(cost: number, units: number, unitLabel: string): string {
    if (!units || units <= 0) return '—';
    const avg = cost / units;
    return `${this.formatUsd(avg)}/${unitLabel}`;
  }

  formatTime(ts: number): string {
    try {
      return new Date(ts).toLocaleTimeString(this.i18n.lang(), { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  async clearActiveScope(): Promise<void> {
    if (this.scope() === 'project' && this.projectId()) {
      await this.usage.clearUsage({ projectId: this.projectId() });
    } else {
      await this.usage.clearUsage();
    }
  }
}
