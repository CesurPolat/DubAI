import { Routes } from '@angular/router';
import { WelcomePageComponent } from './features/welcome/welcome-page/welcome-page.component';
import { HomePageComponent } from './features/home/home-page/home-page.component';
import { SettingsPageComponent } from './features/settings/settings-page/settings-page.component';
import { SubtitleEditorPageComponent } from './features/subtitle-editor/subtitle-editor-page/subtitle-editor-page.component';

export const routes: Routes = [
    { path: '', redirectTo: 'home', pathMatch: 'full' },
    { path: 'welcome', component: WelcomePageComponent },
    { path: 'home', component: HomePageComponent },
    { path: 'settings', component: SettingsPageComponent },
    { path: 'subtitle-editor', component: SubtitleEditorPageComponent }
];
