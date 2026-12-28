import { NgClass, NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, TemplateRef, ViewChild, computed, inject, input, output, signal, type WritableSignal } from '@angular/core';
import type { DependencyId, DependencyProgress } from '../../../../../electron/services/dependency-progress';
import { TranslatePipe } from '@ngx-translate/core';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import { I18nService } from '../../../core/services/i18n.service';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { matCheckCircle, matError, matRefresh } from '@ng-icons/material-icons/baseline';
import type { AppConfigSummary } from '../../../core/models/workspace.models';

const PYTHON_DEPENDENCIES = [
  { id: 'faster-whisper', title: 'settings.dependencies.fasterWhisper', status: 'fasterWhisperReady' },
  { id: 'clearvoice', title: 'settings.dependencies.clearVoice', status: 'clearVoiceReady' },
  { id: 'local-ser', title: 'settings.dependencies.localSer', status: 'serReady' }
] as const;
type PythonDependency = (typeof PYTHON_DEPENDENCIES)[number];

@Component({
  selector: 'app-settings-system-dependencies',
  standalone: true,
  imports: [NgClass, NgIcon, TranslatePipe, NgTemplateOutlet],
  providers: [provideIcons({ matCheckCircle, matError, matRefresh })],
  templateUrl: './settings-system-dependencies.component.html'
})
export class SettingsSystemDependenciesComponent {
  @ViewChild('content', { static: true }) readonly content!: TemplateRef<unknown>;

  private readonly bridge = inject(ElectronBridgeService);
  private readonly i18n = inject(I18nService);

  readonly feedback = output<string>();
  readonly errorFeedback = output<string>();
  readonly openUvrSettings = output<void>();

  readonly sharedConfig = input.required<WritableSignal<AppConfigSummary | null>>();
  readonly config = computed(() => this.sharedConfig()());
  readonly activeUvrModelLabel = input.required<string>();
  readonly reloadConfig = input.required<() => Promise<void>>();
  readonly isCheckingSystem = signal(false);
  readonly isInstallingUvr = signal<boolean>(false);
  readonly uvrInstallStatus = signal<string>('');
  readonly uvrInstallError = signal<string>('');
  readonly pythonDependencies = PYTHON_DEPENDENCIES;
  readonly installingDependency = signal<PythonDependency['id'] | null>(null);
  readonly pythonInstallFeedback = signal<{ id: PythonDependency['id']; ok: boolean; message: string } | null>(null);
  readonly progress = signal<DependencyProgress[]>([]);
  readonly isInstallingPython = computed(() => this.isInstallingUvr() || this.installingDependency() !== null ||
    this.progress().some(event => event.kind === 'package' && event.phase !== 'done' && event.phase !== 'failed'));

  constructor() {
    const stop = this.bridge.onDependencyProgress(event => {
      this.progress.update(events => {
        const index = events.findIndex(item => item.id === event.id && item.kind === event.kind);
        if (index < 0) return [...events, event];
        if (events[index].revision >= event.revision) return events;
        return events.map((item, i) => i === index ? event : item);
      });
    });
    inject(DestroyRef).onDestroy(stop);
  }

  progressFor(id: DependencyId): DependencyProgress[] {
    return this.progress().filter(event => event.id === id);
  }

  async refreshSystemStatus(forceRefresh = false): Promise<void> {
    if (!forceRefresh && this.config()?.systemStatusChecked) return;
    this.isCheckingSystem.set(true);
    try {
      const status = await this.bridge.getSystemStatus(forceRefresh);
      this.sharedConfig().update((prev) => (prev ? { ...prev, ...status } : prev));
    } catch {
      // Non-blocking
    } finally {
      this.isCheckingSystem.set(false);
    }
  }

  async installUvr(gpu = false): Promise<void> {
    if (this.isInstallingPython()) return;
    this.isInstallingUvr.set(true);
    this.uvrInstallError.set('');
    this.uvrInstallStatus.set(
      gpu
        ? this.i18n.instant('settings.feedback.downloadingPytorchCuda25GbAnd')
        : this.i18n.instant('settings.feedback.installingUvrCpuPackages')
    );
    try {
      const res = await this.bridge.installUvrCli(gpu);
      await this.reloadConfig()();
      await this.refreshSystemStatus(true);
      if (res.ok) {
        const message = this.i18n.instant(gpu ? 'settings.feedback.uvrGpuInstalled' : 'settings.feedback.uvrCpuInstalled');
        this.uvrInstallStatus.set(message);
        this.feedback.emit(message);
      } else {
        this.uvrInstallStatus.set('');
        console.error(res.message);
        const message = this.i18n.instant('settings.feedback.uvrInstallationFailed');
        this.uvrInstallError.set(message);
        this.errorFeedback.emit(message);
      }
    } catch (err) {
      console.error(err);
      const msg = this.i18n.instant('settings.feedback.uvrInstallationFailed');
      this.uvrInstallStatus.set('');
      this.uvrInstallError.set(msg);
      this.errorFeedback.emit(msg);
    } finally {
      this.isInstallingUvr.set(false);
    }
  }

  async installPythonDependency(dependency: PythonDependency): Promise<void> {
    if (this.isInstallingPython() || this.isCheckingSystem()) return;

    this.installingDependency.set(dependency.id);
    this.pythonInstallFeedback.set(null);
    let ok = false;
    try {
      const result = await (
        dependency.id === 'faster-whisper'
          ? this.bridge.installFasterWhisper()
          : dependency.id === 'clearvoice'
            ? this.bridge.installClearVoice()
            : this.bridge.installLocalSer()
      );
      if (!result.ok) console.error(result.message);
      ok = result.ok;
      await this.refreshSystemStatus(true);
    } catch (error) {
      console.error(error);
    } finally {
      this.installingDependency.set(null);
    }

    const name = this.i18n.instant(dependency.title);
    const message = this.i18n.instant(ok ? 'settings.dependencies.installed' : 'settings.dependencies.installFailed', { name });
    this.pythonInstallFeedback.set({ id: dependency.id, ok, message });
  }
}
