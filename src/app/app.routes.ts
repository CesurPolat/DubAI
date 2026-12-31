import { Routes } from '@angular/router';
import { HomePageComponent } from './features/home/home-page/home-page.component';

export const routes: Routes = [
    { path: '', redirectTo: 'home', pathMatch: 'full' },
    {
        path: 'welcome',
        loadComponent: () => import('./features/welcome/welcome-page/welcome-page.component').then(m => m.WelcomePageComponent)
    },
    { path: 'home', component: HomePageComponent },
    {
        path: 'manga',
        loadComponent: () => import('./features/manga/manga-page/manga-page.component').then(m => m.MangaPageComponent)
    },
    {
        path: 'series-brain',
        loadComponent: () => import('./features/series-brain/series-brain-page/series-brain-page.component').then(m => m.SeriesBrainPageComponent)
    },
    {
        path: 'settings',
        loadComponent: () => import('./features/settings/settings-page/settings-page.component').then(m => m.SettingsPageComponent)
    },
    {
        path: 'subtitle-editor',
        loadComponent: () => import('./features/subtitle-editor/subtitle-editor-page/subtitle-editor-page.component').then(m => m.SubtitleEditorPageComponent)
    }
];
