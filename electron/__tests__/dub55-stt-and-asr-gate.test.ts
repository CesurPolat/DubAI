import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AudioMixService } from '../modules/dubbing/audio-mix.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import {
  evaluateAsrDubbingClip,
  formatSrtTimestamp,
  segmentsToSrt,
  shouldRunAsrCheckForClip,
  SttService
} from '../modules/dubbing/stt.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import { usageLedger } from '../services/usage-ledger.service';

test('DUB-55 formats SRT timestamps and rolls rounded milliseconds into the next second', () => {
  assert.equal(formatSrtTimestamp(0), '00:00:00,000');
  assert.equal(formatSrtTimestamp(1.045), '00:00:01,045');
  assert.equal(formatSrtTimestamp(3723.456), '01:02:03,456');
  assert.equal(formatSrtTimestamp(3599.9996), '01:00:00,000');
  assert.equal(formatSrtTimestamp(-0.5), '00:00:00,000');
});

test('DUB-55 produces sequential SRT cues after discarding blank text', () => {
  assert.equal(segmentsToSrt([]), '');
  assert.equal(segmentsToSrt([
    { start: 0.125, end: 1, text: '  İyi. ' },
    { start: 1, end: 2, text: ' \n ' },
    { start: 2, end: 3.456, text: 'Birinci satır.\nİkinci satır.' }
  ]), '1\n00:00:00,125 --> 00:00:01,000\nİyi.\n\n2\n00:00:02,000 --> 00:00:03,456\nBirinci satır.\nİkinci satır.\n');
});

function evaluate(expectedText: string, asrText: string, detectedLanguage = 'tr', languageProbability = 0.9) {
  return evaluateAsrDubbingClip({ expectedText, asrText, targetLang: 'tr-TR', detectedLanguage, languageProbability });
}

test('DUB-55 accepts healthy Turkish clips and tolerates tags, casing and inflections', () => {
  assert.equal(evaluate('İyi.', 'İYİ').ok, true);
  assert.equal(evaluate('[angry] Hıh? Korkutucu.', 'Hıh, korkutucu!').coverage, 1);
  assert.equal(evaluate('Yarın buraya tekrar gel.', 'Yarın buraya tekrar geleceğim.', 'TR_tr').ok, true);
  assert.equal(evaluate('Tamam.', 'Tamam.', 'ja').ok, true);
  assert.equal(evaluate('Olur.', 'Olurdu.').coverage, 1);
});

test('DUB-55 detects foreign scripts and confident language leaks with poor word coverage', () => {
  for (const transcription of ['いい', '本当', 'ソレ']) {
    assert.equal(evaluate('Ah, doğru.', transcription).reason, 'foreign-language-leak');
  }
  assert.equal(evaluate('Ah, doğru.', 'Aa, sore...', 'ja-JP', 0.70).reason, 'foreign-language-leak');
  assert.equal(evaluate('Ah, doğru.', 'Aa, sore...', 'ja', 0.69).reason, 'asr-low-coverage');
  assert.equal(evaluate('Ah, doğru.', 'Ah, sore...', 'ja').ok, true);
});

test('DUB-55 detects a missing tail word independently of high coverage', () => {
  const verdict = evaluate('Bu gece buraya tekrar gel.', 'Bu gece buraya tekrar.');
  assert.equal(verdict.reason, 'asr-tail-missing');
  assert.equal(verdict.coverage, 0.8);
  assert.equal(evaluate('Bu gece gel dedim.', 'Bu gece geldim.').reason, 'asr-tail-missing');
});

test('DUB-55 finds low coverage and short-word repetition hallucinations', () => {
  assert.equal(evaluate('Ben bugün okula geç kaldım.', 'Sonra geldim.').reason, 'asr-low-coverage');
  assert.equal(evaluate('İyi.', '').reason, 'asr-low-coverage');
  assert.equal(evaluate('İyi.', 'İyi iyi iyi iyi.').reason, 'asr-repetition');
  assert.equal(evaluate('Gel gel gel şimdi.', 'Gel şimdi.').coverage, 0.5);
});

test('DUB-55 ASR modes respect short text, missing word timings and the tempo boundary', () => {
  const clip = { cleanText: 'Bir iki üç dört.', hasWordTimings: true };
  assert.equal(shouldRunAsrCheckForClip({ ...clip, mode: 'off', tempo: 2, hasWordTimings: false }), false);
  assert.equal(shouldRunAsrCheckForClip({ ...clip, mode: 'all' }), true);
  assert.equal(shouldRunAsrCheckForClip({ ...clip, mode: 'smart' }), false);
  assert.equal(shouldRunAsrCheckForClip({ ...clip, mode: 'smart', cleanText: 'Bir iki üç.' }), true);
  assert.equal(shouldRunAsrCheckForClip({ ...clip, mode: 'smart', hasWordTimings: false }), true);
  assert.equal(shouldRunAsrCheckForClip({ ...clip, mode: 'smart', tempo: 1.1499 }), false);
  assert.equal(shouldRunAsrCheckForClip({ ...clip, mode: 'smart', tempo: 1.15 }), true);
});

test('DUB-55 loads default ASR settings for older configs and rejects invalid values', (t) => {
  const saved: { dubbing: Record<string, unknown> } = { dubbing: { voiceConsistencyCheck: false } };
  t.mock.method(ConfigService, 'get', () => saved);
  const getSttSettings = () => {
    const { asrVerification, sttEngine, sttModel } = ConfigService.getStudioSettings().dubbing;
    return { asrVerification, sttEngine, sttModel };
  };
  const defaults = { asrVerification: 'off', sttEngine: 'faster-whisper', sttModel: 'small' };
  assert.deepEqual(getSttSettings(), defaults);
  assert.equal(ConfigService.getStudioSettings().dubbing.voiceConsistencyCheck, false);
  saved.dubbing = { asrVerification: true, sttEngine: 'unknown', sttModel: 'large' };
  assert.deepEqual(getSttSettings(), defaults);
  for (const sttModel of ['tiny', 'base', 'small', 'medium', 'large-v3-turbo']) {
    const values = { asrVerification: 'all', sttEngine: 'openai-whisper', sttModel };
    saved.dubbing = values;
    assert.deepEqual(getSttSettings(), values);
  }
  saved.dubbing = { asrVerification: 'smart' };
  assert.deepEqual(getSttSettings(), { ...defaults, asrVerification: 'smart' });
});

test('DUB-55 normalizes the OpenRouter STT engine and custom model IDs', (t) => {
  const saved: { dubbing: Record<string, unknown> } = { dubbing: { sttEngine: 'openrouter' } };
  t.mock.method(ConfigService, 'get', () => saved);
  for (const [value, expected] of [
    ['  vendor/my-stt  ', 'vendor/my-stt'],
    ['  ', 'openai/gpt-4o-mini-transcribe'],
    [undefined, 'openai/gpt-4o-mini-transcribe'],
    [123, 'openai/gpt-4o-mini-transcribe']
  ]) {
    saved.dubbing.openrouterSttModel = value;
    const settings = ConfigService.getStudioSettings().dubbing;
    assert.equal(settings.sttEngine, 'openrouter');
    assert.equal(settings.openrouterSttModel, expected);
  }
});

function makeSttFixture(t: TestContext): { workDir: string; filePath: string } {
  const workDir = mkdtempSync(join(tmpdir(), 'dub55-openrouter-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const filePath = join(workDir, 'fixture.wav');
  const pcmSize = 32_000;
  const wav = Buffer.alloc(44 + pcmSize);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcmSize, 40);
  writeFileSync(filePath, wav);
  return { workDir, filePath };
}

function mockOpenRouterStt(t: TestContext, responses: Response[]) {
  t.mock.method(ConfigService, 'get', (key: string) => key === 'openRouterToken' ? '  sk-or-test  ' : undefined);
  return t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/audio/transcriptions');
    assert.ok(init);
    assert.equal(init.method, 'POST');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), 'Bearer sk-or-test');
    assert.equal(headers.get('HTTP-Referer'), 'https://github.com/CesurPolat/DubAI');
    assert.equal(headers.get('X-Title'), 'DubAI');
    assert.ok(init.body instanceof FormData);
    assert.equal(init.body.get('model'), 'vendor/test-stt');
    assert.ok(init.body.get('file') instanceof File);
    const response = responses.shift();
    assert.ok(response, 'Unexpected transcription request');
    return response;
  });
}

test('DUB-55 routes full-file OpenRouter STT and retries HTTP 400 with JSON subtitles', async (t) => {
  const { filePath } = makeSttFixture(t);
  const fetchMock = mockOpenRouterStt(t, [
    new Response('verbose_json unsupported', { status: 400 }),
    Response.json({ text: 'Hello there.', language: 'English' })
  ]);
  const result = await new SttService().transcribeMediaToSubtitles({
    mediaPath: filePath, sourceLang: 'en-US', engine: 'openrouter', openrouterSttModel: 'vendor/test-stt'
  });
  assert.equal(fetchMock.mock.callCount(), 2);
  const forms = fetchMock.mock.calls.map(({ arguments: [, init] }) => {
    assert.ok(init?.body instanceof FormData);
    return init.body;
  });
  assert.deepEqual(forms.map((form) => form.get('response_format')), ['verbose_json', 'json']);
  assert.deepEqual(forms.map((form) => form.get('language')), ['en', 'en']);
  assert.equal(result.detectedLanguage, 'en');
  assert.equal(result.srtContent, '1\n00:00:00,000 --> 00:00:01,000\nHello there.\n');
});

test('DUB-55 routes clip verification through OpenRouter and records reported usage', async (t) => {
  const { filePath, workDir } = makeSttFixture(t);
  const record = t.mock.method(usageLedger, 'record', () => undefined);
  const fetchMock = mockOpenRouterStt(t, [
    Response.json({ text: 'Olur.', language: 'tr', usage: { input_tokens: 6, output_tokens: 2, cost: 0.001 } })
  ]);
  const verifier = new SttService().createClipVerifier({
    engine: 'openrouter', model: 'small', openrouterSttModel: 'vendor/test-stt', targetLang: 'tr', workDir
  });
  t.after(() => verifier.close());
  const result = await verifier.verify(filePath, 'Olur.');
  assert.equal(fetchMock.mock.callCount(), 1);
  const body = fetchMock.mock.calls[0].arguments[1]?.body;
  assert.ok(body instanceof FormData);
  assert.equal(body.get('response_format'), 'verbose_json');
  assert.equal(body.has('language'), false);
  assert.equal(result?.ok, true);
  assert.equal(result?.detectedLanguage, 'tr');
  assert.equal(record.mock.callCount(), 1);
  assert.deepEqual(record.mock.calls[0].arguments[0], {
    area: 'dubbing', op: 'stt', provider: 'openrouter', model: 'vendor/test-stt',
    promptTokens: 6, completionTokens: 2, totalTokens: undefined, costUsd: 0.001
  });
});

test('DUB-55 requires an OpenRouter key for SRT and skips clip verification without it', async (t) => {
  const { filePath, workDir } = makeSttFixture(t);
  t.mock.method(ConfigService, 'get', () => '  ');
  const warn = t.mock.method(console, 'warn', () => undefined);
  const fetchMock = t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('Unexpected fetch')));
  const stt = new SttService();
  await assert.rejects(stt.transcribeMediaToSubtitles({ mediaPath: filePath, engine: 'openrouter' }), {
    message: 'STT_OPENROUTER_KEY_REQUIRED'
  });
  const verifier = stt.createClipVerifier({ engine: 'openrouter', model: 'small', targetLang: 'tr', workDir });
  t.after(() => verifier.close());
  assert.equal(await verifier.verify(filePath, 'Olur.'), undefined);
  assert.equal(await verifier.verify(filePath, 'Olur.'), undefined);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('DUB-55 partial dubbing retries independently of provider timings and traces the accepted clip', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dub55-mix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    dubbing: {
      ...DEFAULT_STUDIO_SETTINGS.dubbing, voiceConsistencyCheck: false, asrVerification: 'all' as const,
      sttEngine: 'openrouter' as const, openrouterSttModel: 'vendor/test-stt'
    }
  }));
  let syntheses = 0;
  const ctx = {
    getProjectSubDir: () => dir,
    getSharedTtsCacheDir: () => dir,
    beginJob: () => new AbortController(),
    endJob: () => {},
    emitProgress: () => {},
    probeAudioDuration: async () => 0.35,
    runWithRateLimitRetry: (work: () => Promise<unknown>) => work(),
    isModerationError: () => false,
    gptService: {
      setActiveUsageContext: () => {},
      getActiveTtsSignature: () => ({ isFreeModel: false, cacheSalt: '' }),
      getActiveTtsReferenceCapability: async () => ({ supportsAudioReference: false, supportsWordTimings: true }),
      synthesizeSpeech: async (_text: string, _voice: string, file: string) => {
        writeFileSync(file, 'audio fixture');
        syntheses++;
        return { fallbackUsed: false, wordTimings: [{ word: 'Olur', start: 0, end: 0.25 }] };
      }
    }
  } as unknown as DubbingContext;
  let verifications = 0;
  const close = t.mock.fn(async () => {});
  const stt = new SttService();
  const createVerifier = t.mock.method(stt, 'createClipVerifier', (_options: Parameters<SttService['createClipVerifier']>[0]) => ({
    verify: async (_file: string, expectedText: string) =>
      evaluate(expectedText, verifications++ === 0 ? 'いい' : 'Olur.'),
    close
  }));
  const service = new AudioMixService(ctx, {
    findCachedUvrVocalPath: () => null,
    resolveSegmentReferences: async () => ({ refs: [], refHash: '' })
  } as never, stt);
  service['prepareMixClips'] = async (clips) => clips.map((clip) => ({ ...clip, durationSec: 0.35 }));
  service['mixSegmentsIntoTrack'] = async () => {};
  const result = await service.synthesizePartialDub({
    projectId: 'test', targetLang: 'tr-TR', duration: 1, targetSegmentIds: ['clip'],
    segments: [{ id: 'clip', start: 0, end: 1, translatedText: 'Olur.', voice: 'nova' }]
  });
  assert.equal(createVerifier.mock.callCount(), 1);
  assert.equal(createVerifier.mock.calls[0].arguments[0].targetLang, 'tr-TR');
  assert.equal(createVerifier.mock.calls[0].arguments[0].engine, 'openrouter');
  assert.equal(createVerifier.mock.calls[0].arguments[0].openrouterSttModel, 'vendor/test-stt');
  assert.equal(close.mock.callCount(), 1);
  assert.ok(syntheses > 1);
  assert.equal(verifications, syntheses);
  const [{ trace }] = JSON.parse(readFileSync(result.dubTrackPath + '.mix-manifest.json', 'utf8'));
  assert.equal(trace.acceptReason, 'retry_clean');
  assert.equal(trace.asrCoverage, 1);
  assert.equal(trace.asrReason, undefined);
});
