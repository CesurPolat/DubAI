import { provideRouter } from '@angular/router';
import { provideTranslateLoader, provideTranslateService } from '@ngx-translate/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { I18nService } from '../../../core/services/i18n.service';
import { StaticTranslateLoader } from '../../../core/i18n/static-translate-loader';
import { HomePageComponent } from './home-page.component';

describe('HomePageComponent', () => {
  let component: HomePageComponent;
  let fixture: ComponentFixture<HomePageComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HomePageComponent],
      providers: [
        provideRouter([]),
        provideTranslateService({ loader: provideTranslateLoader(StaticTranslateLoader), fallbackLang: 'tr' })
      ]
    })
    .compileComponents();

    fixture = TestBed.createComponent(HomePageComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
  it('updates studio controls when the interface language changes', async () => {
    const i18n = TestBed.inject(I18nService);
    const previousLanguage = i18n.lang();
    const host: HTMLElement = fixture.nativeElement;

    try {
      await i18n.setLanguage('tr');
      fixture.detectChanges();
      expect(host.querySelector('[title="Stüdyo Ayarları"]')).not.toBeNull();

      await i18n.setLanguage('en');
      fixture.detectChanges();
      expect(host.querySelector('[title="Studio Settings"]')).not.toBeNull();
    } finally {
      await i18n.setLanguage(previousLanguage);
    }
  });
});
