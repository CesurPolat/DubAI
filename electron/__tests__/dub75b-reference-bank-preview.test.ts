import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import { execFilePromise, type PreviewSpeakerRefsRequest } from '../modules/dubbing/dubbing.types';
import { TtsReferenceService } from '../modules/dubbing/tts-reference.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub75b-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const getProjectSubDir = (id: string) => {
    const dir = path.join(root, id, 'refs');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const makeService = () => new TtsReferenceService({ getProjectSubDir, probeAudioDuration: async () => 3 });
  t.mock.method(ConfigService, 'getStudioSettings', () => DEFAULT_STUDIO_SETTINGS);
  const vocalPath = path.join(root, 'vocals.wav');
  await execFilePromise('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=160:sample_rate=24000:duration=10',
    '-af', 'volume=3', '-c:a', 'pcm_s16le', vocalPath
  ]);
  const request: PreviewSpeakerRefsRequest = {
    projectId: 'episode',
    sourceFilePath: path.join(root, 'missing-source.wav'),
    vocalPath,
    segments: [
      { id: 'a', start: 0, end: 3, speaker: 'Paul', originalText: 'I knew you would come.', translatedText: 'Geleceğini biliyordum.' },
      { id: 'b', start: 3, end: 6, speaker: 'Paul', originalText: 'Get away from the door!', translatedText: 'Kapıdan uzaklaş!', speakingStyle: 'shouting' },
      { id: 'c', start: 6, end: 9, speaker: 'Paul', originalText: 'Do not tell anyone.', translatedText: 'Kimseye söyleme.', speakingStyle: 'whispering' }
    ]
  };
  return { request, vocalPath, makeService, getProjectSubDir, service: makeService() };
}

test('stores a candidate override per project, pins it with a one-clip limit and restores defaults on reset', async (t) => {
  const { service, request, vocalPath, makeService, getProjectSubDir } = await fixture(t);
  const { projectId, segments } = request;
  const [snapshot] = await service.previewSpeakerReferenceBank(request);
  const alternate = snapshot.candidates[1];
  service.setSpeakerRefOverride(projectId, snapshot.speakerKey, alternate.path);
  const jsonFile = path.join(getProjectSubDir(projectId), 'speaker-ref-overrides.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonFile, 'utf8')), { paul: alternate.path });
  assert.equal(makeService().readSpeakerRefOverrides(projectId).paul, alternate.path);
  assert.equal(service.readSpeakerRefOverrides('other-project').paul, undefined);
  assert.throws(() => service.setSpeakerRefOverride(projectId, 'other-speaker', alternate.path));

  const restarted = makeService();
  const refs = await restarted.prepareSpeakerReferenceClips(projectId, vocalPath, segments, 1);
  assert.deepEqual(refs.get('paul'), [alternate.path]);
  assert.equal(restarted.getSpeakerReferenceBank('paul')[0].path, alternate.path);
  const [pinned] = await restarted.previewSpeakerReferenceBank(request);
  assert.equal(pinned.overridden, true);
  assert.equal(pinned.primaryPath, alternate.path);
  assert.equal(pinned.candidates.filter(({ path }) => path === alternate.path).length, 1);

  const sourceOnly = await restarted.prepareSpeakerReferenceClips(projectId, request.sourceFilePath, segments, 1);
  assert.deepEqual(sourceOnly.get('paul'), [alternate.path]);
  assert.equal(restarted.getSpeakerReferenceBank('paul')[0].sampleText, alternate.sampleText);

  restarted.setSpeakerRefOverride(projectId, 'paul', null);
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonFile, 'utf8')), {});
  assert.equal(service.readSpeakerRefOverrides(projectId).paul, undefined);
  const defaults = await service.prepareSpeakerReferenceClips(projectId, vocalPath, segments, 1);
  assert.deepEqual(defaults.get('paul'), [snapshot.primaryPath]);
});

test('a deleted override is ignored and the automatic reference stays primary', async (t) => {
  const { service, request, vocalPath } = await fixture(t);
  const [snapshot] = await service.previewSpeakerReferenceBank(request);
  const alternate = snapshot.candidates[1].path;
  service.setSpeakerRefOverride(request.projectId, 'paul', alternate);
  fs.unlinkSync(alternate);
  // The edited subtitle no longer generates the same cached clip.
  request.segments[1].start += 0.1;

  const refs = await service.prepareSpeakerReferenceClips(request.projectId, vocalPath, request.segments, 3);
  assert.equal(refs.get('paul')?.[0], snapshot.primaryPath);
  const [refreshed] = await service.previewSpeakerReferenceBank(request);
  assert.equal(refreshed.primaryPath, snapshot.primaryPath);
  assert.equal(refreshed.overridden, false);
});

test('preview prefers vocals and returns clip provenance, acoustic scores and speakers without clean candidates', async (t) => {
  const { service, request, vocalPath } = await fixture(t);
  request.segments.push({ id: 'd', start: 9, end: 9.2, speaker: 'Lilia', translatedText: 'Bekle.' });
  const options = { embedFile: async () => ({ embedding: [1, 0] }) };
  const [paul, lilia] = await service.previewSpeakerReferenceBank(request, options);
  assert.equal(paul.speakerKey, 'paul');
  assert.equal(paul.displayName, 'Paul');
  assert.equal(paul.overridden, false);
  assert.equal(paul.primaryPath, paul.candidates[0].path);
  assert.deepEqual(paul.candidates.map(({ bucket }) => bucket), ['neutral', 'intense', 'soft']);
  for (const [index, ref] of paul.candidates.entries()) {
    const seg = request.segments[index];
    assert.equal(ref.segmentId, seg.id);
    assert.equal(ref.sampleText, seg.originalText);
    assert.equal(ref.startSec, seg.start);
    assert.equal(ref.endSec, seg.end);
    assert.equal(ref.durationSec, 3);
    assert.equal(ref.camCosine, 1);
    assert.ok(ref.qualityScore > 0);
  }
  assert.deepEqual(lilia, { speakerKey: 'lilia', displayName: 'Lilia', primaryPath: '', overridden: false, candidates: [] });

  const [fallback] = await service.previewSpeakerReferenceBank({
    ...request, vocalPath: request.sourceFilePath, sourceFilePath: vocalPath
  }, options);
  assert.deepEqual(fallback, paul);
  assert.deepEqual(service.getSpeakerReferenceBank('paul'), []);
});

test('scoped previews prepare only the requested variant and respect the full timeline', async (t) => {
  const { service, request, getProjectSubDir } = await fixture(t);
  request.segments = [
    { id: 'child', start: 0, end: 4, speaker: 'Child Ari', translatedText: 'Bekle.' },
    { id: 'adult', start: 2, end: 6, speaker: 'Adult Ari', translatedText: 'Biliyorum.' }
  ];
  const results = await service.previewSpeakerReferenceBank({ ...request, speakerKeys: ['child ari'] });
  assert.equal(results.length, 1);
  const [child] = results;
  assert.equal(child.displayName, 'Child Ari');
  assert.equal(child.candidates[0].durationSec, 2);
  assert.equal(child.candidates[0].endSec, 2);
  const clips = fs.readdirSync(getProjectSubDir(request.projectId)).filter((name) => name.endsWith('.wav'));
  assert.deepEqual(clips, [path.basename(child.primaryPath)]);
});
