import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { AppComponent } from './app.component';
import { ElectronBridgeService } from './core/services/electron-bridge.service';
import { I18nService } from './core/services/i18n.service';

describe('AppComponent', () => {
  let setupChecker: jasmine.Spy<() => Promise<number>>;
  let navigate: jasmine.Spy<Router['navigate']>;

  beforeEach(async () => {
    setupChecker = jasmine.createSpy('setupChecker').and.resolveTo(0);
    await TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: ElectronBridgeService, useValue: { setupChecker } },
        { provide: I18nService, useValue: {} }
      ],
      imports: [AppComponent],
    }).compileComponents();
    navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it(`should have the 'DubAI' title`, () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app.title).toEqual('DubAI');
  });

  it('renders the router outlet and opens Home when setup is complete', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('router-outlet')).not.toBeNull();
    expect(navigate).toHaveBeenCalledOnceWith(['/home']);
  });

  it('opens Welcome when setup is required', async () => {
    setupChecker.and.resolveTo(1);
    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(navigate).toHaveBeenCalledOnceWith(['/welcome']);
  });
});
