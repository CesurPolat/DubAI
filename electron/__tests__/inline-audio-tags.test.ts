import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelSupportsInlineAudioTags, stripInlineAudioTags } from '../../shared/inline-audio-tags';

test('strips performance tags and collapses whitespace while preserving original-audio markers', () => {
  assert.equal(stripInlineAudioTags('  [angry] Dur!\n[sighs] [softly] Gel. [takes a deep breath]  '), 'Dur! Gel.');
  assert.equal(stripInlineAudioTags('[softly] [ORİJİNAL]\t[ORIGINAL] [sighs]'), '[ORİJİNAL] [ORIGINAL]');
  assert.equal(stripInlineAudioTags('Dur[softly]biraz'), 'Dur biraz');
});

test('handles empty, whitespace-only and tag-only text', () => {
  for (const text of ['', ' \t\n ', '[sighs] [angry]']) {
    assert.equal(stripInlineAudioTags(text), '');
  }
});

test('recognizes inline audio tag support by TTS model ID', () => {
  const cases = [
    ['fish-audio/drama-3', true],
    ['fish-audio/s3-pro:free', true],
    [' ELEVENLABS/ELEVEN-V4 ', true],
    ['qwen/qwen-audio-3.1-tts-next', false],
    ['openai/gpt-4o-mini-tts', false]
  ] as const;
  for (const [model, supported] of cases) {
    assert.equal(modelSupportsInlineAudioTags(model), supported, model);
  }
});
