import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAddPhotoAlternate,
  matAutoFixHigh,
  matClose,
  matCollections,
  matDownload,
  matFolderOpen,
  matGraphicEq,
  matHub,
  matPalette,
  matPause,
  matPictureAsPdf,
  matPlayArrow,
  matSettings
} from '@ng-icons/material-icons/baseline';
import { MangaStoreService } from '../../../../core/services/manga-store.service';
import { SeriesBrainStoreService } from '../../../../core/services/series-brain-store.service';
import { UsagePillComponent } from '../../../../shared/components/usage-pill/usage-pill.component';

@Component({
  selector: 'app-manga-topbar',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, TranslatePipe, NgIcon, UsagePillComponent],
  providers: [
    provideIcons({
      matAddPhotoAlternate,
      matAutoFixHigh,
      matClose,
      matCollections,
      matDownload,
      matFolderOpen,
      matGraphicEq,
      matHub,
      matPalette,
      matPause,
      matPictureAsPdf,
      matPlayArrow,
      matSettings
    })
  ],
  templateUrl: './manga-topbar.component.html'
})
export class MangaTopbarComponent implements OnInit {
  readonly store = inject(MangaStoreService);
  readonly seriesBrain = inject(SeriesBrainStoreService);

  ngOnInit(): void {
    void this.seriesBrain.refreshList(false);
  }

  onChapterNameChange(name: string): void {
    this.store.renameActiveChapter(name);
  }
}
