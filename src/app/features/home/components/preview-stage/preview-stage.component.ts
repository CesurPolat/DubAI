import { TranslatePipe } from '@ngx-translate/core';
import { Component, DestroyRef, ElementRef, effect, inject, viewChild } from '@angular/core';
import { StemPlayer } from '../../../../core/services/stem-mixer';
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
  formatTimecode,
  isKeepOriginalText
} from '../../../../core/models/workspace.models';

@Component({
  selector: 'app-preview-stage',
  standalone: true,
  imports: [TranslatePipe, CommonModule, NgIcon],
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
  readonly isKeepOriginalText = isKeepOriginalText;

  readonly mixModes: AudioMixMode[] = ['original', 'vocal', 'instrumental', 'mix', 'dubbed'];

  readonly rates = [0.75, 1, 1.25, 1.5];

  readonly videoPlayer = viewChild<ElementRef<HTMLVideoElement>>('videoPlayer');
  readonly dubPlayer = viewChild<ElementRef<HTMLAudioElement>>('dubPlayer');
  readonly instPlayer = viewChild<ElementRef<HTMLAudioElement>>('instPlayer');
  readonly vocalPlayer = viewChild<ElementRef<HTMLAudioElement>>('vocalPlayer');

  constructor() {
    const mixer = new StemPlayer();
    inject(DestroyRef).onDestroy(() => mixer.close());
    effect(() => {
      const playing = this.store.isPlaying();
      const rate = this.store.playbackRate();
      const time = this.store.currentTime();
      const mixMode = this.store.audioMixMode();
      const media = this.store.activeMedia();
      const tracks = this.store.tracks();
      const hasDub = Boolean(media?.dubTrackUrl);
      const hasInst = Boolean(media?.instrumentalUrl);
      const hasVocal = Boolean(media?.vocalUrl);

      const videoEl = this.videoPlayer()?.nativeElement;
      const dubEl = this.dubPlayer()?.nativeElement;
      const instEl = this.instPlayer()?.nativeElement;
      const vocalEl = this.vocalPlayer()?.nativeElement;

      const a1Track = tracks.find((t) => t.id === 'originalAudio');
      const a2Track = tracks.find((t) => t.id === 'dubAudio');
      const a1Solo = Boolean(a1Track?.solo);
      const a2Solo = Boolean(a2Track?.solo);
      const anyAudioSolo = a1Solo || a2Solo;

      let videoVol = 0;
      let instVol = 0;
      let vocalVol = 0;
      let dubVol = 0;

      const mixing = this.store.stemPlayback();
      if (mixing) {
        // The video remains the playback clock. Only Web Audio emits sound.
        for (const player of [instEl, vocalEl, dubEl]) {
          if (player && !player.paused) player.pause();
        }
      } else if (anyAudioSolo) {
        if (a1Solo && !a2Solo) {
          videoVol = 1;
          instVol = 0;
          dubVol = 0;
        } else if (a2Solo && !a1Solo) {
          videoVol = 0;
          instVol = 0;
          dubVol = hasDub ? 1 : 0;
        } else {
          if (hasDub && hasInst) {
            videoVol = 0;
            instVol = 0.9;
            dubVol = 1;
          } else if (hasDub) {
            videoVol = 0.22;
            instVol = 0;
            dubVol = 1;
          } else {
            videoVol = 1;
            instVol = 0;
            dubVol = 0;
          }
        }
      } else {
        if (mixMode === 'vocal') {
          videoVol = 0;
          instVol = 0;
          vocalVol = hasVocal ? 1 : 0;
          dubVol = 0;
        } else if (mixMode === 'instrumental') {
          videoVol = 0;
          instVol = hasInst ? 1 : 0;
          vocalVol = 0;
          dubVol = 0;
        } else if (mixMode === 'original' || (!hasDub && !hasInst)) {
          videoVol = 1;
          instVol = 0;
          dubVol = 0;
        } else if (mixMode === 'mix') {
          if (hasInst) {
            // UVR instrumental replaces raw original audio so original vocals are 100% muted
            videoVol = 0;
            instVol = 0.9;
            dubVol = hasDub ? 1 : 0;
          } else {
            videoVol = 0.22;
            instVol = 0;
            dubVol = hasDub ? 1 : 0;
          }
        } else {
          videoVol = 0;
          instVol = 0;
          dubVol = hasDub ? 1 : 0;
        }

        if (a1Track?.muted) {
          videoVol = 0;
          instVol = 0;
          vocalVol = 0;
        }
        if (a2Track?.muted) {
          dubVol = 0;
        }
      }

      let didSeekVideo = false;
      if (videoEl) {
        videoEl.playbackRate = rate;
        const videoThreshold = playing ? 0.35 : 0.02;
        if (Math.abs(videoEl.currentTime - time) > videoThreshold) {
          videoEl.currentTime = time;
          didSeekVideo = true;
        }

        videoEl.muted = videoVol === 0;
        videoEl.volume = videoVol;

        if (playing && videoEl.paused) {
          videoEl.play().catch(() => {});
        } else if (!playing && !videoEl.paused) {
          videoEl.pause();
        }
      }

      const refTime = videoEl ? (didSeekVideo ? time : videoEl.currentTime) : time;
      if (mixing) {
        mixer.sync(this.store.stemLanes(), refTime, playing, rate);
        return;
      }
      mixer.close();
      const audioDriftThreshold = playing && !didSeekVideo ? 0.12 : 0.02;

      if (instEl) {
        instEl.playbackRate = rate;
        const instTarget = Number.isFinite(instEl.duration) ? Math.min(refTime, instEl.duration) : refTime;
        if (Math.abs(instEl.currentTime - instTarget) > audioDriftThreshold) {
          instEl.currentTime = instTarget;
        }

        instEl.muted = instVol === 0;
        instEl.volume = instVol;

        if (playing && instEl.paused && refTime < (instEl.duration || Infinity)) {
          instEl.play().catch(() => {});
        } else if (!playing && !instEl.paused) {
          instEl.pause();
        }
      }

      if (vocalEl) {
        vocalEl.playbackRate = rate;
        const vocalTarget = Number.isFinite(vocalEl.duration) ? Math.min(refTime, vocalEl.duration) : refTime;
        if (Math.abs(vocalEl.currentTime - vocalTarget) > audioDriftThreshold) {
          vocalEl.currentTime = vocalTarget;
        }

        vocalEl.muted = vocalVol === 0;
        vocalEl.volume = vocalVol;

        if (playing && vocalEl.paused && refTime < (vocalEl.duration || Infinity)) {
          vocalEl.play().catch(() => {});
        } else if (!playing && !vocalEl.paused) {
          vocalEl.pause();
        }
      }

      if (dubEl) {
        dubEl.playbackRate = rate;
        const dubTarget = Number.isFinite(dubEl.duration) ? Math.min(refTime, dubEl.duration) : refTime;
        if (Math.abs(dubEl.currentTime - dubTarget) > audioDriftThreshold) {
          dubEl.currentTime = dubTarget;
        }

        dubEl.muted = dubVol === 0;
        dubEl.volume = dubVol;

        if (playing && dubEl.paused && refTime < (dubEl.duration || Infinity)) {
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

}
