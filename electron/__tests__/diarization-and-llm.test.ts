import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { LlmClientService } from '../modules/ai/llm-client.service';
import { isVoiceprintName, withEnergyHints } from '../modules/dubbing/diarization.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import { llmTraceService } from '../services/llm-trace.service';
import { usageLedger } from '../services/usage-ledger.service';

test('classifies loudness relative to the cluster median or the episode median', () => {
  const hints = withEnergyHints([
    { loudnessDb: -25, clusterId: 'A' },
    { loudnessDb: -20, clusterId: 'A' },
    { loudnessDb: -20, clusterId: 'A' },
    { loudnessDb: -16, clusterId: 'A' },
    ...Array.from({ length: 5 }, () => ({ loudnessDb: -24 })),
    { loudnessDb: -19 },
    { loudnessDb: -80, clusterId: 'A' },
    {}
  ]).map(({ energyHint }) => energyHint);
  assert.deepEqual(hints, [
    'quiet', 'normal', 'normal', 'loud',
    'normal', 'normal', 'normal', 'normal', 'normal',
    'loud', 'quiet', undefined
  ]);
});

test('allows canonical voiceprint names and rejects generic labels and numbered clones', () => {
  for (const name of ['Child Rudeus', 'Man-God', ' Eris ']) {
    assert.equal(isVoiceprintName(name), true, name);
  }
  for (const name of ['Male Teenager 1', 'Female Student', 'Eris 2', 'SPK_4', 'Narrator', '', null]) {
    assert.equal(isVoiceprintName(name), false, String(name));
  }
});

function mockAnalysisResponse(t: TestContext, lines: Array<Record<string, string>>) {
  t.mock.method(ConfigService, 'get', (key: string) => key === 'gptToken' ? 'sk-test-only' : undefined);
  t.mock.method(ConfigService, 'getStudioSettings', () => DEFAULT_STUDIO_SETTINGS);
  t.mock.method(llmTraceService, 'record', () => {});
  t.mock.method(usageLedger, 'record', () => {});
  return t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '```json\n' + JSON.stringify({ lines }) + '\n```' } }]
  }));
}

const items = [
  { id: 'short', text: 'Really?', start: 0, end: 1, needsStyle: true },
  { id: 'short-unstyled', text: 'Yes.', start: 1, end: 2, needsStyle: true },
  { id: 'long', text: 'I knew you would come back.', start: 2, end: 5 }
];

test('keeps selective speaking styles and speaker reasons from fenced analysis JSON', async (t) => {
  const fetchMock = mockAnalysisResponse(t, [
    { id: 'short', speaker: 'Eris', speakingStyle: '  Whisper in disbelief  ', speakerReason: ' CAM++   SPK_4 baskın ' },
    { id: 'short-unstyled', speaker: 'Eris', speakerReason: 'bir iki üç dört beş altı yedi sekiz dokuz on onbir oniki onüç ondört onbeş' },
    { id: 'long', speaker: 'Eris' }
  ]);
  const client = new LlmClientService(() => ({}));
  const { lines } = await client.analyzeCharactersBatch(items, [], undefined, undefined, {
    skipSpeakingStyle: true, includeSpeakerReason: true
  });

  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(lines.map(({ id, speakingStyle, speakerReason }) => [id, speakingStyle, speakerReason]), [
    ['short', 'Whisper in disbelief', 'CAM++ SPK_4 baskın'],
    ['short-unstyled', 'Speak naturally', 'bir iki üç dört beş altı yedi sekiz dokuz on onbir oniki onüç ondört'],
    ['long', '', undefined]
  ]);
});

test('omits disabled speaker reasons and supplies default style in regular mode', async (t) => {
  mockAnalysisResponse(t, [{ id: 'long', speaker: 'Eris', speakerReason: 'LN sahnesi' }]);
  const client = new LlmClientService(() => ({}));
  const { lines } = await client.analyzeCharactersBatch([items[2]], [], undefined, undefined, {
    includeSpeakerReason: false
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].speakingStyle, 'Speak naturally');
  assert.equal(Object.hasOwn(lines[0], 'speakerReason'), false);
});
