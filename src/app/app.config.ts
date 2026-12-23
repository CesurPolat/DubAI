import { ApplicationConfig, provideZoneChangeDetection } from '@angular/core';
import { provideTranslateLoader, provideTranslateService } from '@ngx-translate/core';
import { StaticTranslateLoader } from './core/i18n/static-translate-loader';
import { provideRouter } from '@angular/router';

import { routes } from './app.routes';
import { IAPIs } from '../../electron/preload';

export const appConfig: ApplicationConfig = {
  providers: [
    provideZoneChangeDetection({ eventCoalescing: true }),
    provideRouter(routes),
    provideTranslateService({ loader: provideTranslateLoader(StaticTranslateLoader), fallbackLang: 'tr' })
  ]
};

declare global {
  interface Window {
    API: IAPIs;
  }
}