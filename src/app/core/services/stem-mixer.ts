export const STEM_IDS = ['vocal', 'backing', 'background', 'dub'] as const;
export type StemId = typeof STEM_IDS[number];
export type StemSource = { path?: string; url?: string };
export type StemSources = Partial<Record<StemId, StemSource>>;
export type StemControls = { solo?: StemId; muted: readonly StemId[] };

type StemChannel = {
  url: string;
  audio: HTMLAudioElement;
  source: MediaElementAudioSourceNode;
  gain: GainNode;
  target: number;
};

// Keep silent lanes running so solo changes never restart a decoder mid-sentence.
export class StemPlayer {
  private context?: AudioContext;
  private channels = new Map<StemId, StemChannel>();

  sync(lanes: ReturnType<typeof resolveStemLanes>, time: number, playing: boolean, rate: number): void {
    const context = this.context ??= new AudioContext();
    if (playing && context.state === 'suspended') void context.resume().catch(() => {});
    for (const lane of lanes) {
      let channel = this.channels.get(lane.id);
      if (channel && channel.url !== lane.url) {
        this.release(channel);
        this.channels.delete(lane.id);
        channel = undefined;
      }
      if (!lane.url) continue;
      if (!channel) {
        const audio = new Audio();
        audio.crossOrigin = 'anonymous';
        audio.preload = 'auto';
        const source = context.createMediaElementSource(audio);
        const gain = context.createGain();
        gain.gain.value = 0;
        source.connect(gain).connect(context.destination);
        audio.src = lane.url;
        channel = { audio, source, gain, url: lane.url, target: 0 };
        this.channels.set(lane.id, channel);
      }
      const { audio, gain } = channel;
      const target = lane.audible ? 1 : 0;
      if (channel.target !== target) {
        gain.gain.setTargetAtTime(target, context.currentTime, 0.005);
        channel.target = target;
      }
      if (audio.playbackRate !== rate) audio.playbackRate = rate;
      const end = Number.isFinite(audio.duration) ? audio.duration : Infinity;
      const position = Math.min(time, end);
      if (Math.abs(audio.currentTime - position) > (playing && !audio.paused ? 0.08 : 0.015)) {
        audio.currentTime = position;
      }
      if (playing && time < end) {
        if (audio.paused && !audio.error) void audio.play().catch(() => {});
      } else if (!audio.paused) audio.pause();
    }
  }

  private release({ audio, source, gain }: StemChannel): void {
    audio.pause();
    source.disconnect();
    gain.disconnect();
    audio.removeAttribute('src');
    audio.load();
  }

  close(): void {
    if (!this.context) return;
    this.channels.forEach(channel => this.release(channel));
    this.channels.clear();
    void this.context.close();
    this.context = undefined;
  }
}

export function resolveStemLanes(sources: StemSources, controls: StemControls) {
  const solo = controls.solo && sources[controls.solo]?.url ? controls.solo : undefined;
  return STEM_IDS.map(id => {
    const source = sources[id];
    const muted = controls.muted.includes(id);
    return {
      id, ...source, muted, solo: solo === id,
      audible: Boolean(source?.url) && (solo ? solo === id : !muted)
    };
  });
}

export function toggleStem(controls: StemControls, id: StemId, action: 'solo' | 'mute'): StemControls {
  const others = controls.muted.filter(other => other !== id);
  if (action === 'solo') {
    return { solo: controls.solo === id ? undefined : id, muted: others };
  }
  return {
    solo: controls.solo === id ? undefined : controls.solo,
    muted: controls.muted.includes(id) ? others : [...others, id]
  };
}
