import { resolveStemLanes, StemPlayer, toggleStem, type StemControls } from './stem-mixer';

describe('DUB-78 stem mixer', () => {
  const sources = { vocal: { url: 'a' }, dub: { url: 'b' }, background: { url: 'c' } };
  const audible = (controls: StemControls) =>
    resolveStemLanes(sources, controls).filter(lane => lane.audible).map(lane => lane.id);

  it('switches exclusive solo, remembers other mutes and ignores missing sources', () => {
    let state = toggleStem({ muted: [] }, 'background', 'mute');
    expect(audible(state)).toEqual(['vocal', 'dub']);
    state = toggleStem(state, 'vocal', 'solo');
    expect(audible(state)).toEqual(['vocal']);
    state = toggleStem(state, 'dub', 'solo');
    expect(audible(state)).toEqual(['dub']);
    state = toggleStem(state, 'dub', 'mute');
    expect(audible(state)).toEqual(['vocal']);
    expect(audible({ solo: 'backing', muted: [] })).toEqual(['vocal', 'background', 'dub']);
    expect(audible(toggleStem(state, 'vocal', 'mute'))).toEqual([]);
  });

  it('keeps muted lanes on the video clock across solo, seek, rate and pause', () => {
    const players: HTMLAudioElement[] = [];
    const gains: jasmine.Spy[] = [];
    const close = jasmine.createSpy('close');
    const disconnect = jasmine.createSpy('disconnect');
    spyOn(window, 'Audio').and.callFake(function () {
      const audio = {
        paused: true, duration: 60, currentTime: 0, playbackRate: 1,
        play() { this.paused = false; return Promise.resolve(); },
        pause() { this.paused = true; }, removeAttribute() {}, load() {}
      };
      const player = audio as unknown as HTMLAudioElement;
      players.push(player);
      return player;
    });
    spyOn(window, 'AudioContext').and.callFake(function () { return {
      currentTime: 1, close,
      createMediaElementSource: () => ({ connect: (gain: GainNode) => gain, disconnect }),
      createGain: () => {
        const setTargetAtTime = jasmine.createSpy('setTargetAtTime');
        gains.push(setTargetAtTime);
        return { gain: { value: 0, setTargetAtTime }, connect() {}, disconnect };
      }
    } as unknown as AudioContext; });
    const mixer = new StemPlayer();
    const lanes = resolveStemLanes(sources, { solo: 'dub', muted: [] });
    mixer.sync(lanes, 12, true, 1.25);
    expect(players.length).toBe(3);
    expect(players.every(p => !p.paused && p.currentTime === 12 && p.playbackRate === 1.25)).toBeTrue();
    expect(gains[0]).not.toHaveBeenCalled();
    expect(gains[2]).toHaveBeenCalledWith(1, 1, 0.005);
    mixer.sync(resolveStemLanes(sources, { solo: 'vocal', muted: [] }), 24, false, 1);
    expect(players.length).toBe(3);
    expect(gains[0]).toHaveBeenCalledWith(1, 1, 0.005);
    expect(gains[2]).toHaveBeenCalledWith(0, 1, 0.005);
    expect(players.every(p => p.paused && p.currentTime === 24)).toBeTrue();
    const refreshed = { ...sources, dub: { url: 'b?v=2' } };
    mixer.sync(resolveStemLanes(refreshed, { muted: [] }), 24, true, 1);
    expect(players.length).toBe(4);
    expect(players[2].paused).toBeTrue();
    expect(players[3].src).toBe('b?v=2');
    expect(players[3].currentTime).toBe(24);
    mixer.close();
    expect(disconnect).toHaveBeenCalledTimes(8);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
