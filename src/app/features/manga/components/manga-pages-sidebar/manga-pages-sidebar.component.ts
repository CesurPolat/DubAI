import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matArrowDownward,
  matArrowUpward,
  matAutoAwesome,
  matCheckCircle,
  matColorLens,
  matDeleteOutline,
  matErrorOutline,
  matFolderOpen,
  matHourglassTop
} from '@ng-icons/material-icons/baseline';
import { MangaStoreService } from '../../../../core/services/manga-store.service';

@Component({
  selector: 'app-manga-pages-sidebar',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matArrowDownward,
      matArrowUpward,
      matAutoAwesome,
      matCheckCircle,
      matColorLens,
      matDeleteOutline,
      matErrorOutline,
      matFolderOpen,
      matHourglassTop
    })
  ],
  templateUrl: './manga-pages-sidebar.component.html'
})
export class MangaPagesSidebarComponent {
  readonly store = inject(MangaStoreService);
}
