import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideTranslateService } from '@ngx-translate/core';
import type { DependencyProgress } from '../../../../../electron/services/dependency-progress';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import { SettingsSystemDependenciesComponent } from './settings-system-dependencies.component';

describe('DUB-64 setup progress', () => {
  it('renders each transfer in its own card, ignores stale snapshots and detaches on destroy', () => {
    let report!: (event: DependencyProgress) => void;
    const stop = jasmine.createSpy('unsubscribe');
    TestBed.configureTestingModule({
      imports: [SettingsSystemDependenciesComponent],
      providers: [provideTranslateService(), { provide: ElectronBridgeService, useValue: {
        onDependencyProgress: (cb: typeof report) => { report = cb; return stop; }
      } }]
    });
    const fixture = TestBed.createComponent(SettingsSystemDependenciesComponent);
    fixture.componentRef.setInput('sharedConfig', signal(null));
    fixture.componentRef.setInput('activeUvrModelLabel', 'UVR');
    fixture.componentRef.setInput('reloadConfig', async () => {});
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const view = component.content.createEmbeddedView({});
    const host: HTMLElement = view.rootNodes.find(node => node.nodeType === Node.ELEMENT_NODE);
    const event: DependencyProgress = {
      id: 'local-ser', kind: 'model', phase: 'downloading', detail: 'emotion2vec', amount: '3MB / 4MB',
      percent: 75, revision: 4, history: [{ phase: 'preparing', detail: 'funasr' }]
    };
    report(event);
    report({ ...event, revision: 3, percent: 25 });
    report({ ...event, id: 'uvr', kind: 'package', detail: 'torch', percent: null, revision: 5 });
    view.detectChanges();
    const ser = host.querySelector('[data-setting-id="local-ser"]')!;
    expect(ser.querySelector('progress')?.value).toBe(75);
    expect(ser.querySelector('details')?.textContent).toContain('funasr');
    expect(host.querySelector('[data-setting-id="uvr-dependency"] progress')?.hasAttribute('value')).toBeFalse();
    expect(component.isInstallingPython()).toBeTrue();
    report({ ...event, id: 'uvr', kind: 'package', phase: 'failed', percent: null, revision: 6 });
    view.detectChanges();
    expect(host.querySelector('[data-setting-id="uvr-dependency"] progress')).toBeNull();
    expect(component.isInstallingPython()).toBeFalse();
    view.destroy();
    fixture.destroy();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
