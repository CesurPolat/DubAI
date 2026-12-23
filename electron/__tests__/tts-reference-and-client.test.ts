import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import { fetchOpenRouterTtsCatalog } from '../services/setup.service';

function temporaryDirectory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'dubai-electron-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('resolves reference modes against local fixtures', async (t) => {
  const dir = temporaryDirectory(t);
  const source = join(dir, 'source.wav');
  const identity = join(dir, 'identity.wav');
  const previous = join(dir, 'previous.wav');
  writeFileSync(source, 'source fixture');
  writeFileSync(identity, '3');
  writeFileSync(previous, '1.5');

  // Install the FFmpeg stub before dubbing.types captures the promisified execFile.
  const runFfmpeg = t.mock.fn(async (command: string, args: string[]) => {
    assert.equal(command, 'ffmpeg');
    if (args.includes('volumedetect')) {
      return { stdout: '', stderr: 'mean_volume: -20.0 dB\nmax_volume: -8.0 dB' };
    }
    assert.deepEqual(args.slice(0, 5), ['-y', '-ss', '0.000000', '-i', source]);
    writeFileSync(args[args.length - 1], args[args.indexOf('-t') + 1]);
    return { stdout: '', stderr: '' };
  });
  const originalExecFile = childProcess.execFile;
  const execFile = Object.assign(() => {
    throw new Error('Expected promisified FFmpeg call');
  }, { [promisify.custom]: runFfmpeg });
  Reflect.set(childProcess, 'execFile', execFile);
  t.after(() => { childProcess.execFile = originalExecFile; });

  const { TtsReferenceService } = await import('../modules/dubbing/tts-reference.service');
  const service = new TtsReferenceService({
    getProjectSubDir: () => dir,
    probeAudioDuration: async (file) => Number(readFileSync(file, 'utf8'))
  });
  function referenceRequest(
    end: number,
    mode: 'fixed' | 'per-line' | 'continuity-3ref',
    forceInstructions?: boolean
  ) {
    return {
      projectId: 'fixture', sourceFilePath: source,
      timeline: [{ id: 'line', start: 0, end, originalText: 'Really?', translatedText: 'Öyle mi?', voice: 'echo' }],
      group: { segmentIds: ['line'], start: 0, end },
      speakerKey: 'eris', fixedRefs: [identity], maxRefs: 3, forceInstructions,
      settings: {
        ...DEFAULT_STUDIO_SETTINGS.dubbing, ttsRefMode: mode,
        sendInstructionsWithRef: false, normalizeRefLufs: false
      },
      previousDub: { path: previous, text: 'Merhaba.', hash: 'previous-dub' }
    };
  }

  await t.test('fixed uses identity references without cutting the current line', async () => {
    const result = await service.resolveSegmentReferences(referenceRequest(2, 'fixed'));
    assert.deepEqual(result.refs, [identity]);
    assert.equal(result.shortestRefSec, 3);
    assert.equal(result.autoForceInstructions, false);
    assert.equal(runFfmpeg.mock.callCount(), 0);
  });

  await t.test('per-line uses its own reference at exactly 2 seconds', async () => {
    const result = await service.resolveSegmentReferences(referenceRequest(2, 'per-line'));
    assert.equal(result.refs.length, 1);
    const own = result.refs[0];
    assert.ok(typeof own === 'object');
    assert.notEqual(own.path, identity);
    assert.equal(own.text, 'Really?');
    assert.equal(result.shortestRefSec, 2);
    assert.equal(result.fellBackFromPerLine, false);
    assert.equal(result.autoForceInstructions, false);
    assert.equal(runFfmpeg.mock.callCount(), 2);
  });

  await t.test('a shorter per-line reference falls back, forces instructions and changes the cache key', async () => {
    const req = referenceRequest(1.999999, 'per-line');
    const enabled = await service.resolveSegmentReferences(req);
    const disabled = await service.resolveSegmentReferences({
      ...req, settings: { ...req.settings, autoForceInstructionsShortRef: false }
    });
    assert.deepEqual(enabled.refs, [identity]);
    assert.deepEqual(disabled.refs, enabled.refs);
    assert.equal(enabled.shortestRefSec, 3);
    assert.equal(enabled.fellBackFromPerLine, true);
    assert.equal(enabled.autoForceInstructions, true);
    assert.equal(disabled.autoForceInstructions, false);
    assert.notEqual(enabled.refHash, disabled.refHash);
    assert.equal(runFfmpeg.mock.callCount(), 2);
  });

  await t.test('continuity uses identity, previous dub and a qualifying short original reference in order', async () => {
    const result = await service.resolveSegmentReferences(referenceRequest(1.2, 'continuity-3ref'));
    assert.equal(result.refs.length, 3);
    assert.deepEqual(result.refs.slice(0, 2), [identity, { path: previous, text: 'Merhaba.' }]);
    const own = result.refs[2];
    assert.ok(typeof own === 'object');
    assert.equal(own.text, 'Really?');
    assert.equal(result.shortestRefSec, 1.2);
    assert.equal(result.autoForceInstructions, true);
  });

  await t.test('DUB-37 explicit manual opt-out (forceInstructions: false) prevents backend auto-forcing on short refs', async () => {
    const autoForced = await service.resolveSegmentReferences(referenceRequest(1.2, 'continuity-3ref', undefined));
    const optedOut = await service.resolveSegmentReferences(referenceRequest(1.2, 'continuity-3ref', false));
    assert.equal(autoForced.autoForceInstructions, true);
    assert.equal(optedOut.autoForceInstructions, false);
    assert.notEqual(autoForced.refHash, optedOut.refHash);
  });

  await t.test('DUB-45 skips per-line own-segment reference when original and translation share the opening proper noun (Lohman/Ruijerd echo guard)', async () => {
    const { hasSharedOpeningToken } = await import('../modules/dubbing/tts-reference.service');
    assert.equal(hasSharedOpeningToken('Lohman is... dead.', 'Lohman... öldü.'), true);
    assert.equal(hasSharedOpeningToken('Ruijerd began to tell me...', 'Ruijerd bana anlatmaya başladı...'), true);
    assert.equal(hasSharedOpeningToken('This sword is amazing!', 'Bu kılıç harika!'), false);

    const callsBefore = runFfmpeg.mock.callCount();
    const echoReq = {
      ...referenceRequest(2.4, 'per-line'),
      timeline: [{ id: 'line', start: 0, end: 2.4, originalText: 'Lohman is... dead.', translatedText: 'Lohman... öldü.', voice: 'verse' }]
    };
    const res = await service.resolveSegmentReferences(echoReq);
    assert.deepEqual(res.refs, [identity]);
    assert.equal(res.fellBackFromPerLine, true);
    assert.equal(runFfmpeg.mock.callCount(), callsBefore);
  });
});

test('continuity guard rejects fallback, clipping, excess tempo and undersized clips', async () => {
  const { passesContinuityDriftGuard } = await import('../modules/dubbing/tts-reference.service');
  assert.equal(passesContinuityDriftGuard(false, false, 1.15, 1.2), true);
  assert.equal(passesContinuityDriftGuard(true, false, 1, 2), false);
  assert.equal(passesContinuityDriftGuard(false, true, 1, 2), false);
  assert.equal(passesContinuityDriftGuard(false, false, 1.151, 2), false);
  assert.equal(passesContinuityDriftGuard(false, false, 1, 1.199), false);
});

test('parses OpenRouter TTS catalog speed bounds, word timings and reference limits', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/audio/speech/models');
    return Response.json({ data: [
      {
        id: 'fixture/with-controls',
        input_modalities: [{ type: 'audio', supported_inputs: { references: { max: 3 } } }],
        output_modalities: [{ type: 'speech', supported_parameters: {
          speed: { min: 0.5, max: 2 }, timestamp_granularities: { values: ['word', 'segment'] }
        } }]
      },
      {
        id: 'fixture/basic',
        output_modalities: [{ type: 'speech', supported_parameters: {
          timestamp_granularities: { values: ['segment'] }
        } }]
      }
    ] });
  });
  const byId = new Map((await fetchOpenRouterTtsCatalog(true)).map((model) => [model.id, model]));
  assert.equal(fetchMock.mock.callCount(), 1);
  const supported = byId.get('fixture/with-controls');
  assert.ok(supported);
  assert.equal(supported.supportsSpeed, true);
  assert.equal(supported.speedMin, 0.5);
  assert.equal(supported.speedMax, 2);
  assert.equal(supported.supportsWordTimings, true);
  assert.equal(supported.supportsAudioReference, true);
  assert.equal(supported.maxAudioReferences, 3);
  const basic = byId.get('fixture/basic');
  assert.ok(basic);
  assert.equal(basic.supportsSpeed, false);
  assert.equal(basic.speedMin, undefined);
  assert.equal(basic.speedMax, undefined);
  assert.equal(basic.supportsWordTimings, false);
  assert.equal(basic.supportsAudioReference, false);
  assert.equal(basic.maxAudioReferences, 0);
});

test('decodes plain base64 audio and word timings in seconds', async () => {
  const { parseTtsJsonResponse } = await import('../modules/ai/tts-client.service');
  const audio = Buffer.from([1, 2, 3]);
  assert.deepEqual(parseTtsJsonResponse(Buffer.from(JSON.stringify({
    audio_base64: audio.toString('base64'),
    word_timings: [{ word: 'İyi', start: 0.125, end: 0.5 }]
  }))), { audio, mediaType: undefined, wordTimings: [{ word: 'İyi', start: 0.125, end: 0.5 }] });
});

test('decodes data URLs and converts millisecond timings into sorted seconds', async () => {
  const { parseTtsJsonResponse } = await import('../modules/ai/tts-client.service');
  const audio = Buffer.from([4, 5, 6]);
  assert.deepEqual(parseTtsJsonResponse(Buffer.from(JSON.stringify({
    output: {
      audio: 'data:audio/wav;base64,' + audio.toString('base64'),
      word_timings: { unit: 'milliseconds', words: [
        { text: 'misin', start_ms: 500, end_ms: 750 },
        { text: '  İyi  ', start: '125', end: 500 },
        { text: 'discard', start: 800, end: 700 }
      ] }
    }
  }))), {
    audio, mediaType: 'audio/wav',
    wordTimings: [{ word: 'İyi', start: 0.125, end: 0.5 }, { word: 'misin', start: 0.5, end: 0.75 }]
  });
});

test('round-trips timing sidecars and rejects them after audio replacement', async (t) => {
  const { readTtsWordTimings, writeTtsWordTimings } = await import('../modules/ai/tts-client.service');
  const audioPath = join(temporaryDirectory(t), 'clip.wav');
  const words = [{ word: 'İyi', start: 0.125, end: 0.5 }];
  writeFileSync(audioPath, 'first clip');
  assert.equal(readTtsWordTimings(audioPath), undefined);
  writeTtsWordTimings(audioPath, words);
  assert.ok(existsSync(audioPath + '.timings.json'));
  assert.deepEqual(readTtsWordTimings(audioPath), words);
  writeFileSync(audioPath, 'replacement with a different size');
  assert.equal(readTtsWordTimings(audioPath), undefined);
  writeTtsWordTimings(audioPath);
  assert.equal(existsSync(audioPath + '.timings.json'), false);
});
