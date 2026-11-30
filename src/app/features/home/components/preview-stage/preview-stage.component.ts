import { Component, ElementRef, ViewChild, effect, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAdd,
  matAudiotrack,
  matForward5,
  matMovie,
  matPause,
  matPlayArrow,
  matReplay5,
  matSubtitles,
  matVolumeUp
} from '@ng-icons/material-icons/baseline';
import { WorkspaceStoreService } from '../../../../core/services/workspace-store.service';
import {
  AudioMixMode,
  SubtitleOverlayMode,
  formatTimecode
} from '../../../../core/models/workspace.models';

@Component({
  selector: 'app-preview-stage',
  standalone: true,
  imports: [CommonModule, NgIcon],
  providers: [
    provideIcons({
      matAdd,
      matAudiotrack,
      matForward5,
      matMovie,
      matPause,
      matPlayArrow,
      matReplay5,
      matSubtitles,
      matVolumeUp
    })
  ],
  templateUrl: './preview-stage.component.html'
})
export class PreviewStageComponent {
  readonly store = inject(WorkspaceStoreService);
  readonly formatTimecode = formatTimecode;

  readonly mixModes: { id: AudioMixMode; label: string }[] = [
    { id: 'original', label: 'Orijinal' },
    { id: 'mix', label: 'Miks' },
    { id: 'dubbed', label: 'Dublaj' }
  ];

  readonly overlayModes: { id: SubtitleOverlayMode; label: string }[] = [
    { id: 'both', label: 'İki Dil' },
    { id: 'translated', label: 'Çeviri' },
    { id: 'original', label: 'Orijinal' },
    { id: 'off', label: 'Kapalı' }
  ];

  readonly rates = [0.75, 1, 1.25, 1.5];

  @ViewChild('videoPlayer') videoPlayer?: ElementRef<HTMLVideoElement>;

  constructor() {
    effect(() => {
      const playing = this.store.isPlaying();
      const rate = this.store.playbackRate();
      const time = this.store.currentTime();
      const el = this.videoPlayer?.nativeElement;
      if (!el) return;

      el.playbackRate = rate;
      if (Math.abs(el.currentTime - time) > 0.35) {
        el.currentTime = time;
      }
      if (playing && el.paused) {
        el.play().catch(() => {});
      } else if (!playing && !el.paused) {
        el.pause();
      }
    });
  }

  onVideoMetadataLoaded(event: Event): void {
    const el = event.target as HTMLVideoElement;
    if (el.duration && Number.isFinite(el.duration)) {
      this.store.updateActiveMediaDuration(el.duration);
    }
  }

  cycleOverlayMode(): void {
    const order: SubtitleOverlayMode[] = ['both', 'translated', 'original', 'off'];
    const idx = order.indexOf(this.store.subtitleOverlayMode());
    this.store.subtitleOverlayMode.set(order[(idx + 1) % order.length]);
  }

  get overlayModeLabel(): string {
    return this.overlayModes.find((m) => m.id === this.store.subtitleOverlayMode())?.label ?? 'İki Dil';
  }
}
