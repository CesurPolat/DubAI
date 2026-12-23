import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigService, DEFAULT_STUDIO_SETTINGS, type TranslationRule } from '../services/config.service';

test('migrates saved defaults and preserves edited and custom rules', (t) => {
  const saved: TranslationRule[] = [
    {
      id: 'duration-budget', title: 'Length', description: '', enabled: false, builtIn: true,
      promptText: 'STRICT DUBBING LENGTH BUDGET: Each item includes a target "maxChars" derived from its real spoken duration (~13.5 Turkish chars/sec). ' +
        'NEVER exceed "maxChars" by more than ~10% on tight lines (< 2.8s). Drop redundant pronouns ("ben/sen/biz/o" when already in the verb suffix) and filler words, and choose punchy, concise spoken Turkish phrases so the voice actor NEVER rushes or gets clipped at the end.'
    },
    {
      id: 'prosody-pauses', title: 'My prosody', description: 'Custom edit',
      promptText: 'Only pause between clauses.', enabled: false, builtIn: true
    },
    {
      id: 'custom', title: 'Glossary', description: 'Series terms',
      promptText: 'Keep character names unchanged.', enabled: true, builtIn: false
    }
  ];
  t.mock.method(ConfigService, 'get', (key: string) => {
    assert.equal(key, 'translationRules');
    return saved;
  });

  const rules = ConfigService.getTranslationRules();
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  assert.deepEqual(byId.get('prosody-pauses'), saved[1]);
  assert.deepEqual(byId.get('custom'), saved[2]);
  assert.equal(byId.get('inline-emotion-tags')?.enabled, false);
  assert.equal(byId.get('inline-emotion-tags')?.builtIn, true);
  assert.equal(byId.get('duration-budget')?.enabled, false);
  assert.match(byId.get('duration-budget')!.promptText, /durationSec >= 2\.0, preserve the verbs and full meaning/);
  assert.match(byId.get('duration-budget')!.promptText, /Only compress tight lines \(durationSec < 2\.0\)/);
  assert.match(byId.get('tr-natural-dub')!.promptText, /comma-separated vocatives.*second-person direct address/);
  assert.match(byId.get('honorifics-strip')!.promptText, /noble, "Efendi .*teacher or mentor, "Usta/);
});

test('fills missing settings and preserves valid booleans and reference modes', (t) => {
  t.mock.method(ConfigService, 'get', (key: string) => {
    assert.equal(key, 'studioSettings');
    return {
      diarization: { includeSpeakerReason: false, autoSplitDualVoice: false },
      dubbing: { autoForceInstructionsShortRef: false, ttsRefMode: 'continuity-3ref' }
    };
  });
  assert.deepEqual(ConfigService.getStudioSettings(), {
    ...DEFAULT_STUDIO_SETTINGS,
    diarization: { includeSpeakerReason: false, autoSplitDualVoice: false },
    dubbing: {
      ...DEFAULT_STUDIO_SETTINGS.dubbing,
      autoForceInstructionsShortRef: false,
      ttsRefMode: 'continuity-3ref'
    }
  });
});

test('normalizes allowed, missing, and invalid overlap separation settings', (t) => {
  let mode: unknown;
  t.mock.method(ConfigService, 'get', () => ({ speaker: { overlapSeparation: mode } }));
  assert.equal(ConfigService.getStudioSettings().speaker.overlapSeparation, 'off');
  mode = 'mossformer2';
  assert.equal(ConfigService.getStudioSettings().speaker.overlapSeparation, 'mossformer2');
  mode = 'off';
  assert.equal(ConfigService.getStudioSettings().speaker.overlapSeparation, 'off');
  mode = 'unknown';
  assert.equal(ConfigService.getStudioSettings().speaker.overlapSeparation, 'off');
});

test('defaults invalid booleans and modes and clamps legacy numeric settings', (t) => {
  t.mock.method(ConfigService, 'get', () => ({
    diarization: { includeSpeakerReason: 'false' },
    dubbing: { autoForceInstructionsShortRef: 0, ttsRefMode: 'unknown', ttsRefClipCount: '4', maxTtsSpeed: '1.25' },
    uvr: { snapMinCharsPerSec: '7', karaokePass: 'invalid', karaokeModel: 'nonexistent.ckpt' }
  }));
  const settings = ConfigService.getStudioSettings();
  assert.equal(settings.diarization.includeSpeakerReason, true);
  assert.equal(settings.dubbing.autoForceInstructionsShortRef, true);
  assert.equal(settings.dubbing.ttsRefMode, 'fixed');
  assert.equal(settings.dubbing.ttsRefClipCount, 3);
  assert.equal(settings.dubbing.maxTtsSpeed, 1.25);
  assert.equal(settings.uvr.snapMinCharsPerSec, 10);
  assert.equal(settings.uvr.karaokePass, 'off');
  assert.equal(settings.uvr.karaokeModel, 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt');
});

test('preserves valid UVR 2nd-pass karaoke settings for both Mel-Band and MDX-Net models', (t) => {
  t.mock.method(ConfigService, 'get', () => ({
    uvr: { karaokePass: 'on', karaokeModel: 'UVR_MDXNET_KARA_2.onnx' }
  }));
  const settings = ConfigService.getStudioSettings();
  assert.equal(settings.uvr.karaokePass, 'on');
  assert.equal(settings.uvr.karaokeModel, 'UVR_MDXNET_KARA_2.onnx');
});

test('DUB-21 voiceprint scope preserves valid values and defaults to project', (t) => {
  let voiceprintScope: unknown;
  t.mock.method(ConfigService, 'get', () => ({ speaker: { voiceprintScope } }));
  assert.equal(DEFAULT_STUDIO_SETTINGS.speaker.voiceprintScope, 'project');
  assert.equal(ConfigService.getStudioSettings().speaker.voiceprintScope, 'project');
  for (const scope of ['project', 'series', 'off'] as const) {
    voiceprintScope = scope;
    assert.equal(ConfigService.getStudioSettings().speaker.voiceprintScope, scope);
  }
  voiceprintScope = 'global';
  assert.equal(ConfigService.getStudioSettings().speaker.voiceprintScope, 'project');
});
