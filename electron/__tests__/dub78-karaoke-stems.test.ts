import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import { UvrVocalService } from '../modules/dubbing/uvr-vocal.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

const available = (name: string, args: string[]) =>
  spawnSync(name, args, { windowsHide: true, stdio: 'ignore' }).status === 0;
const ffmpeg = (args: string[]) =>
  execFileSync('ffmpeg', ['-loglevel', 'error', ...args], { windowsHide: true });

for (const mode of ['selective', 'full'] as const) {
  test(`DUB-78 ${mode} karaoke lanes align to the episode and cache as a pair`, async (t) => {
    if (!available('ffmpeg', ['-version'])) return t.skip('Requires FFmpeg');
    if (mode === 'selective' && !['py', 'python'].some((name) => available(name, ['-c', 'import numpy,soundfile']))) {
      return t.skip('Selective UVR requires NumPy and SoundFile');
    }
    const root = mkdtempSync(join(tmpdir(), 'dub78-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    t.mock.method(ConfigService, 'get', () => undefined);
    t.mock.method(ConfigService, 'getStudioSettings', () => ({
      ...DEFAULT_STUDIO_SETTINGS,
      uvr: { ...DEFAULT_STUDIO_SETTINGS.uvr, mode, karaokePass: 'auto', tailRecoveryMode: 'off' }
    }));
    const sourceFilePath = join(root, 'source.wav');
    // A silent six-second episode with one short speech zone in the middle.
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '6', sourceFilePath]);
    const service = new UvrVocalService({
      beginJob: () => new AbortController(), endJob() {}, emitProgress() {},
      getBaseWorkRoot: () => root, getProjectSubDir: () => root,
      probeAudioDuration: async () => 6, runFfmpegSimple: async (args: string[]) => ffmpeg(args)
    } as unknown as DubbingContext);
    let passes = 0;
    // Replace only the model inference. Exercise real packing, splicing, encoding and cache reads.
    Object.assign(service, {
      resolveUvrCommand: async () => ({ cmd: 'mock', prefixArgs: [] }),
      runAudioSeparator: async ({ outDir }: { outDir: string }) => {
        passes++;
        for (const label of ['Instrumental', 'Vocals']) {
          const audible = passes % 2 === 0 && label === 'Instrumental';
          ffmpeg(['-f', 'lavfi', '-i', audible ? 'sine=frequency=400:sample_rate=44100' : 'anullsrc=r=44100',
            '-ac', '2', '-t', '6', join(outDir, `audio_(${label})_test.wav`)]);
        }
      }
    });
    const ranges = [{ start: 2.5, end: 3.5 }];
    const req = { projectId: 'p', sourceFilePath, speechRanges: ranges, songRanges: ranges };
    const result = await service.separateVocals(req);
    assert.equal(result.selectiveMode, mode === 'selective');
    assert.ok(result.backingVocalPath && result.cleanBackgroundPath);
    function decode(file: string) {
      const data = ffmpeg(['-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1']);
      assert.equal(data.length, 6 * 8000 * 2);
      const audible = (sec: number) => data.subarray(sec * 16000, sec * 16000 + 1600).some((byte) => byte !== 0);
      return [audible(0), audible(3), audible(5)];
    }
    assert.deepEqual(decode(result.cleanBackgroundPath), [false, false, false]);
    const full = mode === 'full';
    assert.deepEqual(decode(result.backingVocalPath), [full, true, full]);
    assert.deepEqual(decode(result.instrumentalPath), [full, true, full]);
    const cached = await service.separateVocals(req);
    assert.equal(cached.cached, true);
    assert.equal(cached.backingVocalPath, result.backingVocalPath);
    assert.equal(cached.cleanBackgroundPath, result.cleanBackgroundPath);
    assert.equal(passes, 2);
    writeFileSync(result.backingVocalPath, '');
    assert.ok(!(await service.separateVocals(req)).cached);
    assert.equal(passes, 4);
  });
}
