import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchOpenRouterLlmCatalog } from '../services/setup.service';

test('DUB-65 only recommends audio input models with text output for emotion analysis', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [
    { id: 'test/audio', architecture: { input_modalities: ['text', 'audio'], output_modalities: ['text'] } },
    { id: 'test/tts', architecture: { input_modalities: ['audio'], output_modalities: ['audio'] } },
    { id: 'test/text', architecture: { input_modalities: ['text'] } },
    { id: 'test/unknown' }
  ] }));
  const catalog = await fetchOpenRouterLlmCatalog(true);
  assert.deepEqual(catalog.filter(m => m.supportsAudioInput).map(m => m.id), ['test/audio']);
  assert.equal(catalog.length, 3);
});
