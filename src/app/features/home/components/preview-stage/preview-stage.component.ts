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
  @ViewChild('dubPlayer') dubPlayer?: ElementRef<HTMLAudioElement>;
  @ViewChild('instPlayer') instPlayer?: ElementRef<HTMLAudioElement>;

  constructor() {
    effect(() => {
      const playing = this.store.isPlaying();
      const rate = this.store.playbackRate();
      const time = this.store.currentTime();
      const mixMode = this.store.audioMixMode();
      const media = this.store.activeMedia();
      const hasDub = Boolean(media?.dubTrackUrl);
      const hasInst = Boolean(media?.instrumentalUrl);

      const videoEl = this.videoPlayer?.nativeElement;
      const dubEl = this.dubPlayer?.nativeElement;
      const instEl = this.instPlayer?.nativeElement;

      if (videoEl) {
        videoEl.playbackRate = rate;
        if (Math.abs(videoEl.currentTime - time) > 0.35) {
          videoEl.currentTime = time;
        }

        if (mixMode === 'original' || (!hasDub && !hasInst)) {
          videoEl.muted = false;
          videoEl.volume = 1;
        } else if (mixMode === 'mix') {
          if (hasInst) {
            // UVR instrumental replaces raw original audio so original vocals are 100% muted
            videoEl.muted = true;
            videoEl.volume = 0;
          } else {
            videoEl.muted = false;
            videoEl.volume = 0.22;
          }
        } else {
          videoEl.muted = true;
          videoEl.volume = 0;
        }

        if (playing && videoEl.paused) {
          videoEl.play().catch(() => {});
        } else if (!playing && !videoEl.paused) {
          videoEl.pause();
        }
      }

      if (instEl) {
        instEl.playbackRate = rate;
        if (Math.abs(instEl.currentTime - time) > 0.35) {
          instEl.currentTime = time;
        }

        if (mixMode === 'mix') {
          instEl.muted = false;
          instEl.volume = 0.9;
        } else {
          instEl.muted = true;
          instEl.volume = 0;
        }

        if (playing && instEl.paused && time < (instEl.duration || Infinity)) {
          instEl.play().catch(() => {});
        } else if (!playing && !instEl.paused) {
          instEl.pause();
        }
      }

      if (dubEl) {
        dubEl.playbackRate = rate;
        if (Math.abs(dubEl.currentTime - time) > 0.35) {
          dubEl.currentTime = time;
        }

        if (mixMode === 'original') {
          dubEl.muted = true;
          dubEl.volume = 0;
        } else {
          dubEl.muted = false;
          dubEl.volume = 1;
        }

        if (playing && dubEl.paused && time < (dubEl.duration || Infinity)) {
          dubEl.play().catch(() => {});
        } else if (!playing && !dubEl.paused) {
          dubEl.pause();
        }
      }
    });
  }

  onVideoMetadataLoaded(event: Event): void {
    const el = event.target as HTMLVideoElement;
    if (el.duration && Number.isFinite(el.duration)) {
      this.store.updateActiveMediaDuration(el.duration);
    }
  }

  onVideoTimeUpdate(event: Event): void {
    const el = event.target as HTMLVideoElement;
    if (this.store.isPlaying()) {
      this.store.syncTimeFromMedia(el.currentTime);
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
