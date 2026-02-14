import { Component } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { matArrowBack } from '@ng-icons/material-icons/baseline';

@Component({
  selector: 'app-subtitle-editor-page',
  standalone: true,
  imports: [CommonModule, RouterLink, NgIcon],
  providers: [provideIcons({ matArrowBack })],
  templateUrl: './subtitle-editor-page.component.html',
  styleUrl: './subtitle-editor-page.component.css'
})
export class SubtitleEditorPageComponent {}
