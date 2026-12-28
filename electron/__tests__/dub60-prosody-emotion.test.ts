import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeClipWithOpenRouterAudio,
  analyzePcmProsody,
  formatAudioEmotionResult,
  mapSerWorkerOutput,
  pcm16leToWavBuffer,
  shouldRunEmotionModelForSegment,
  type ProsodyFeatures
} from '../modules/dubbing/prosody-emotion.service';
import { SER_WORKER_PY } from '../modules/dubbing/ser-worker-script';
import {
  deriveSceneEmotionFlow,
  isHighIntensityEmotion
} from '../modules/dubbing/scene-emotion.service';
import { shouldPinIdentityReference } from '../modules/dubbing/tts-reference.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';

function makeSinePcm(
  durationSec: number,
  freqFn: (t: number, durationSec: number) => number,
  ampFn: (t: number, durationSec: number) => number,
  sampleRate = 16000
): Buffer {
  const totalSamples = Math.round(durationSec * sampleRate);
  const buf = Buffer.alloc(totalSamples * 2);
  let phase = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const freq = freqFn(t, durationSec);
    const amp = ampFn(t, durationSec);
    phase += (2 * Math.PI * freq) / sampleRate;
    const val = Math.max(-1, Math.min(1, amp * Math.sin(phase)));
    buf.writeInt16LE(Math.round(val * 32767), i * 2);
  }
  return buf;
}

function makeSyllablePcm(durationSec: number, syllablesPerSec: number, amplitude: number, freqHz = 180): Buffer {
  return makeSinePcm(
    durationSec,
    () => freqHz,
    (t) => {
      const cycle = (t * syllablesPerSec) % 1;
      const envelope = Math.sin(Math.PI * cycle);
      return amplitude * Math.pow(Math.max(0, envelope), 1.5);
    }
  );
}

test('DUB-60 analyzePcmProsody distinguishes whisper, shouting, and dynamic burst energy', () => {
  const whisper = analyzePcmProsody(makeSyllablePcm(1.6, 3.5, 0.02));
  assert.equal(whisper.energyDynamic, 'whisper');
  assert.doesNotMatch(whisper.prosodyHint, /\bwhisper\b/i);
  assert.match(whisper.prosodyHint, /low volume/i);

  const shouting = analyzePcmProsody(makeSyllablePcm(1.6, 3.5, 0.6));
  assert.equal(shouting.energyDynamic, 'shouting');
  assert.match(shouting.prosodyHint, /shouting/i);

  const burst = analyzePcmProsody(
    makeSinePcm(
      1.6,
      () => 190,
      (t) => (t >= 1.1 && t <= 1.35 ? 0.55 : 0.06)
    )
  );
  assert.equal(burst.energyDynamic, 'burst');
  assert.match(burst.prosodyHint, /burst/i);
});

test('DUB-60 analyzePcmProsody detects rising vs flat pitch contour and slow vs fast speech rate', () => {
  const rising = analyzePcmProsody(
    makeSinePcm(
      1.6,
      (t, dur) => 140 + (150 * t) / dur,
      (t) => 0.16 * Math.pow(Math.max(0, Math.sin(Math.PI * ((t * 3.5) % 1))), 1.5)
    )
  );
  assert.equal(rising.pitchTrend, 'rising');
  assert.equal(rising.speechRate, 'normal');
  assert.equal(rising.energyDynamic, 'steady');
  assert.match(rising.prosodyHint, /rising inflection/i);

  const neutralFlat = analyzePcmProsody(makeSyllablePcm(1.6, 3.5, 0.16, 180));
  assert.equal(neutralFlat.pitchTrend, 'flat');
  assert.equal(neutralFlat.speechRate, 'normal');
  assert.equal(neutralFlat.energyDynamic, 'steady');
  assert.equal(neutralFlat.hasLeadingBreath, false);
  assert.equal(neutralFlat.prosodyHint, '');

  const slow = analyzePcmProsody(makeSyllablePcm(2.0, 1.5, 0.16, 180));
  assert.equal(slow.speechRate, 'slow');
  assert.match(slow.prosodyHint, /slow pace/i);

  const fast = analyzePcmProsody(makeSyllablePcm(2.0, 6.0, 0.16, 180));
  assert.equal(fast.speechRate, 'fast');
  assert.match(fast.prosodyHint, /fast pace/i);

  const leadingBreath = analyzePcmProsody(
    makeSinePcm(
      1.6,
      () => 180,
      (t) => (t < 0.25 ? 0.015 : 0.25 * Math.pow(Math.max(0, Math.sin(Math.PI * ((t * 3.5) % 1))), 1.5))
    )
  );
  assert.equal(leadingBreath.hasLeadingBreath, true);
  assert.match(leadingBreath.prosodyHint, /breathy onset/i);
});

test('DUB-60 shouldRunEmotionModelForSegment gates off, smart, and all modes accurately', () => {
  const steadyProsody: ProsodyFeatures = {
    pitchTrend: 'flat',
    speechRate: 'normal',
    energyDynamic: 'steady',
    hasLeadingBreath: false,
    prosodyHint: ''
  };
  const burstProsody: ProsodyFeatures = {
    ...steadyProsody,
    energyDynamic: 'burst',
    prosodyHint: 'sudden vocal burst'
  };

  assert.equal(
    shouldRunEmotionModelForSegment({
      durationSec: 2.5,
      energyHint: 'loud',
      prosody: burstProsody,
      text: 'Watch out!',
      mode: 'off'
    }),
    false
  );
  assert.equal(
    shouldRunEmotionModelForSegment({
      durationSec: 0.4,
      energyHint: 'normal',
      prosody: steadyProsody,
      text: 'Okay.',
      mode: 'all'
    }),
    true
  );
  assert.equal(
    shouldRunEmotionModelForSegment({
      durationSec: 2.0,
      energyHint: 'normal',
      prosody: steadyProsody,
      text: 'The weather is clear today.',
      mode: 'smart'
    }),
    false
  );
  assert.equal(
    shouldRunEmotionModelForSegment({
      durationSec: 1.0,
      energyHint: 'loud',
      prosody: burstProsody,
      text: 'Stop!',
      mode: 'smart'
    }),
    false
  );
  assert.equal(
    shouldRunEmotionModelForSegment({
      durationSec: 1.5,
      energyHint: 'normal',
      prosody: burstProsody,
      text: 'Stay right there.',
      mode: 'smart'
    }),
    true
  );
  assert.equal(
    shouldRunEmotionModelForSegment({
      durationSec: 1.5,
      energyHint: 'normal',
      prosody: steadyProsody,
      text: 'Wait… what?!',
      mode: 'smart'
    }),
    true
  );
  assert.equal(
    shouldRunEmotionModelForSegment({
      durationSec: 1.5,
      energyHint: 'quiet',
      prosody: steadyProsody,
      text: 'I cannot tell anyone.',
      mode: 'smart'
    }),
    true
  );
});

test('DUB-60 analyzeClipWithOpenRouterAudio sends input_audio WAV payload and handles errors gracefully', async (t) => {
  const wav = pcm16leToWavBuffer(makeSyllablePcm(1.2, 3.5, 0.2), 16000);
  let capturedBody: Record<string, unknown> | undefined;

  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return Response.json({
      choices: [
        {
          message: {
            content: '```json\n{"emotion":"angry","intensity":"high","deliveryHint":"Sharp confrontational shout"}\n```'
          }
        }
      ],
      usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138, cost: 0.0002 }
    });
  });

  const result = await analyzeClipWithOpenRouterAudio({
    wavBuffer: wav,
    apiKey: 'sk-or-v1-test-key',
    model: 'google/gemini-2.5-flash',
    text: 'Get out of here!',
    speaker: 'Eris'
  });

  assert.equal(result?.label, 'angry');
  assert.equal(result?.intensity, 'high');
  assert.equal(result?.deliveryHint, 'Sharp confrontational shout');
  assert.equal(result?.source, 'openrouter-audio');
  assert.equal(formatAudioEmotionResult(result), 'angry (high): Sharp confrontational shout');

  const messages = capturedBody?.['messages'] as Array<{ content: Array<Record<string, unknown>> }>;
  const audioPart = messages?.[0]?.content?.find((part) => part['type'] === 'input_audio') as
    | { type: string; input_audio: { data: string; format: string } }
    | undefined;
  assert.equal(audioPart?.type, 'input_audio');
  assert.equal(audioPart?.input_audio?.format, 'wav');
  assert.equal(audioPart?.input_audio?.data, wav.toString('base64'));

  // Missing API key
  t.mock.method(ConfigService, 'get', () => '');
  assert.equal(await analyzeClipWithOpenRouterAudio({ wavBuffer: wav }), null);

  // Malformed JSON response
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: 'not valid json at all' } }] })
  );
  assert.equal(await analyzeClipWithOpenRouterAudio({ wavBuffer: wav, apiKey: 'sk-or-v1-test-key' }), null);

  // HTTP error
  t.mock.method(globalThis, 'fetch', async () => new Response('Server error', { status: 500 }));
  assert.equal(await analyzeClipWithOpenRouterAudio({ wavBuffer: wav, apiKey: 'sk-or-v1-test-key' }), null);
});

test('DUB-60 SER worker script and label mapper respect confidence gate and missing funasr fallback', () => {
  assert.match(SER_WORKER_PY, /FUNASR_NOT_INSTALLED/);
  assert.match(SER_WORKER_PY, /iic\/emotion2vec_plus_base/);
  assert.equal(mapSerWorkerOutput('angry', 0.49), null);
  assert.deepEqual(mapSerWorkerOutput('fearful', 0.86), {
    label: 'fearful',
    intensity: 'high',
    deliveryHint: 'with trembling fear',
    confidence: 0.86,
    source: 'local-ser'
  });
});

test('DUB-60 deriveSceneEmotionFlow integrates audioEmotion and prosodyHint and triggers high-emotion identity pinning', () => {
  const flow = deriveSceneEmotionFlow([
    {
      id: 'calm',
      start: 0,
      end: 1.5,
      speakingStyle: 'Speak naturally',
      audioEmotion: 'neutral (low): calm and steady'
    },
    {
      id: 'intense',
      start: 8.0,
      end: 9.8,
      speakingStyle: 'Speak naturally',
      audioEmotion: 'angry (high): sharp confrontational tone',
      prosodyHint: 'loud shouting, fast pace'
    },
    {
      id: 'whispered',
      start: 16.5,
      end: 18.5,
      speakingStyle: 'Speak softly',
      prosodyHint: 'soft breathy whisper, slow pace'
    }
  ]);

  const calm = flow.get('calm')!;
  assert.equal(calm.effectiveStyle, 'Speak naturally');
  assert.equal(calm.highEmotion, false);

  const intense = flow.get('intense')!;
  assert.match(intense.effectiveStyle, /sharp confrontational tone/i);
  assert.match(intense.effectiveStyle, /loud shouting/i);
  assert.match(intense.effectiveStyle, /fast pace/i);
  assert.equal(intense.sceneMood, 'anger');
  assert.equal(intense.highEmotion, true);
  assert.equal(isHighIntensityEmotion(intense.effectiveStyle), true);
  assert.equal(
    shouldPinIdentityReference(intense.effectiveStyle, 'Stay back!', { ttsRefMode: 'per-line' }),
    true
  );

  const whispered = flow.get('whispered')!;
  assert.match(whispered.effectiveStyle, /Speak softly/);
  assert.match(whispered.effectiveStyle, /soft breathy whisper, slow pace/);
  assert.equal(whispered.sceneMood, 'whisper');
  assert.equal(whispered.highEmotion, false);
});

test('DUB-65 speaker reset restores the mode but preserves AI engine and model preferences', t => {
  const diarization = { emotionAnalysisMode: 'all', emotionEngine: 'local-ser', openrouterEmotionModel: 'test/audio' };
  t.mock.method(ConfigService, 'get', () => ({ diarization }));
  const save = t.mock.method(ConfigService, 'set', () => {});
  const reset = ConfigService.resetStudioSettings('speaker');
  assert.deepEqual(reset.diarization, { ...DEFAULT_STUDIO_SETTINGS.diarization,
    emotionEngine: 'local-ser', openrouterEmotionModel: 'test/audio' });
  assert.equal(save.mock.callCount(), 1);
});

test('DUB-60 ConfigService normalizes emotionAnalysisMode, emotionEngine, and openrouterEmotionModel', (t) => {
  let rawSettings: unknown = undefined;
  t.mock.method(ConfigService, 'get', () => rawSettings);

  assert.equal(ConfigService.getStudioSettings().diarization.emotionAnalysisMode, 'off');
  assert.equal(ConfigService.getStudioSettings().diarization.emotionEngine, 'openrouter-audio');
  assert.equal(ConfigService.getStudioSettings().diarization.openrouterEmotionModel, 'google/gemini-3.8-flash');

  rawSettings = {
    diarization: {
      emotionAnalysisMode: 'smart',
      emotionEngine: 'local-ser',
      openrouterEmotionModel: '  google/gemini-2.5-pro  '
    }
  };
  const valid = ConfigService.getStudioSettings();
  assert.equal(valid.diarization.emotionAnalysisMode, 'smart');
  assert.equal(valid.diarization.emotionEngine, 'local-ser');
  assert.equal(valid.diarization.openrouterEmotionModel, 'google/gemini-2.5-pro');

  rawSettings = {
    diarization: {
      emotionAnalysisMode: 'invalid-mode',
      emotionEngine: 'unknown-engine',
      openrouterEmotionModel: '   '
    }
  };
  const fallback = ConfigService.getStudioSettings();
  assert.deepEqual(fallback.diarization, DEFAULT_STUDIO_SETTINGS.diarization);
});
