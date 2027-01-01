import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { GptService } from '../services/gpt.service';
import { VoiceCalibrationService } from '../services/voice-calibration.service';

test('voice preview reuses an in-flight sample and caches it for the matching TTS settings', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-voice-preview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let signature = 'model-one';
  const synthesizeSpeech = t.mock.fn(async (_text: string, voice: string, destination: string) => {
    assert.equal(voice, 'Kore');
    await Promise.resolve();
    fs.writeFileSync(destination, 'audio fixture');
  });
  const service = new VoiceCalibrationService({
    getActiveTtsSignature: () => ({ cacheSalt: signature }),
    synthesizeSpeech
  } as unknown as GptService, () => root, () => root);

  const [first, second] = await Promise.all([service.previewVoice('Kore'), service.previewVoice('kore')]);
  assert.equal(first, second);
  assert.equal(fs.readFileSync(first, 'utf8'), 'audio fixture');
  assert.equal(await service.previewVoice('Kore'), first);
  assert.equal(synthesizeSpeech.mock.callCount(), 1);

  signature = 'model-two';
  assert.notEqual(await service.previewVoice('Kore'), first);
  assert.equal(synthesizeSpeech.mock.callCount(), 2);
  await assert.rejects(service.previewVoice('unknown'), /Unknown studio voice/);
});
