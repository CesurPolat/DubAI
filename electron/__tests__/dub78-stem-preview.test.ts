import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { StemPreviewService } from '../modules/dubbing/stem-preview.service';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dub78-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const service = new StemPreviewService({ getProjectSubDir: () => dir });
  return { dir, service };
}

test('DUB-78 switches karaoke channels as a pair and retains the isolated dub', async t => {
  const { dir, service } = fixture(t);
  const instrumentalPath = join(dir, 'uvr_abc_instrumental.mp3');
  const backing = join(dir, 'uvr_abc_backing.mp3');
  const background = join(dir, 'uvr_abc_background.mp3');
  const dubTrackPath = join(dir, 'dub_track_1.mp3');
  const req = { projectId: 'ep', segments: [], instrumentalPath, dubTrackPath };
  for (const file of [instrumentalPath, backing, dubTrackPath]) writeFileSync(file, 'fixture');
  const partial = await service.resolve(req);
  assert.equal(partial.background, instrumentalPath);
  assert.equal(partial.backing, undefined);
  writeFileSync(background, 'fixture');
  assert.deepEqual(await service.resolve(req), { vocal: undefined, backing, background, dub: dubTrackPath });
});

function tone(file: string, seconds: number, hz: number) {
  const length = seconds * 16000;
  const wav = Buffer.alloc(44 + length * 2);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(length * 2, 40);
  for (let i = 0; i < length; i++) wav.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * hz * i / 16000)), 44 + i * 2);
  writeFileSync(file, wav);
}

function levels(file: string) {
  const pcm = execFileSync('ffmpeg', [
    '-v', 'error', '-i', file, '-ac', '1', '-ar', '16000', '-f', 's16le', '-'
  ], { windowsHide: true });
  assert.ok(Math.abs(pcm.length / 32000 - 4) < 0.03);
  return (time: number, hz: number) => {
    let x = 0, y = 0;
    for (let i = 0; i < 4000; i++) {
      const sample = pcm.readInt16LE((time * 16000 + i) * 2);
      const angle = 2 * Math.PI * hz * i / 16000;
      x += sample * Math.sin(angle);
      y += sample * Math.cos(angle);
    }
    return Math.hypot(x, y) / 4000;
  };
}

test('DUB-78 cached MossFormer2 replaces mixed vocals in-place and aligns secondary audio with karaoke', async t => {
  if (spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0) return t.skip('Requires FFmpeg');
  const { dir, service } = fixture(t);
  const vocalPath = join(dir, 'voice.wav');
  tone(vocalPath, 4, 300);
  const stat = statSync(vocalPath);
  const key = createHash('sha1').update(JSON.stringify([
    'mossformer2-v1', vocalPath, stat.size, stat.mtimeMs, 850, 3150
  ])).digest('hex');
  const folder = join(dir, 'overlap_ss', key);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'meta.json'), JSON.stringify({ windowStart: 0.85 }));
  tone(join(folder, 's1.wav'), 2.3, 600);
  tone(join(folder, 's2.wav'), 2.3, 900);
  const req = { projectId: 'ep', vocalPath, segments: [
    { id: 'a', start: 1, end: 2.5 }, { id: 'b', start: 1.5, end: 3 }
  ] };
  const [mixed, same] = await Promise.all([service.resolve(req), service.resolve(req)]);
  assert.deepEqual(same, mixed);
  const primary = levels(mixed.vocal!);
  const secondary = levels(mixed.backing!);
  assert.ok(primary(0.25, 300) > 2000 && primary(3.5, 300) > 2000);
  assert.ok(primary(2, 300) < 50 && primary(2, 600) > 2000 && primary(2, 900) < 50);
  assert.ok(secondary(0.25, 900) < 50 && secondary(2, 900) > 2000 && secondary(3.5, 900) < 50);
  const backingVocalPath = join(dir, 'backing.wav');
  const cleanBackgroundPath = join(dir, 'background.wav');
  tone(backingVocalPath, 4, 1200);
  tone(cleanBackgroundPath, 4, 1500);
  const karaoke = await service.resolve({ ...req, backingVocalPath, cleanBackgroundPath });
  const combined = levels(karaoke.backing!);
  assert.ok(combined(0.25, 1200) > 2000 && combined(2, 1200) > 2000 && combined(2, 900) > 2000);
  assert.equal(karaoke.background, cleanBackgroundPath);
  const stale = await service.resolve({ ...req, segments: req.segments.map(s => ({ ...s, start: s.start + 0.1 })) });
  assert.equal(stale.backing, undefined);
  assert.equal(stale.vocal, vocalPath);
});
