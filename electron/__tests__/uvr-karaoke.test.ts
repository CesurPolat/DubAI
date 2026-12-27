import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildUvrCacheKey,
  hasSongDialogueOverlap,
  pickSeparatedStemFiles,
  shouldRunKaraokePass
} from '../modules/dubbing/uvr-vocal.service';

const MEL_BAND = 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt' as const;
const MDX_KARA2 = 'UVR_MDXNET_KARA_2.onnx' as const;

test('shouldRunKaraokePass gates on mode (off/auto/on), song overlap, vocal presence, and primary-model duplication', () => {
  assert.equal(
    shouldRunKaraokePass({ karaokePass: 'off', karaokeModel: MEL_BAND }, 'UVR-MDX-NET-Inst_HQ_3.onnx', true),
    false
  );
  assert.equal(
    shouldRunKaraokePass({ karaokePass: 'auto', karaokeModel: MEL_BAND }, 'UVR-MDX-NET-Inst_HQ_3.onnx', true, false),
    false
  );
  assert.equal(
    shouldRunKaraokePass({ karaokePass: 'auto', karaokeModel: MEL_BAND }, 'UVR-MDX-NET-Inst_HQ_3.onnx', true, true),
    true
  );
  assert.equal(
    hasSongDialogueOverlap([{ start: 10, end: 12 }], [{ start: 100, end: 120 }]),
    false
  );
  assert.equal(
    hasSongDialogueOverlap([{ start: 10, end: 12 }], [{ start: 11, end: 15 }]),
    true
  );
  assert.equal(
    shouldRunKaraokePass({ karaokePass: 'on', karaokeModel: MEL_BAND }, 'UVR-MDX-NET-Inst_HQ_3.onnx', false),
    false
  );
  assert.equal(
    shouldRunKaraokePass({ karaokePass: 'on', karaokeModel: MDX_KARA2 }, 'UVR_MDXNET_KARA_2.onnx', true),
    false
  );
  assert.equal(
    shouldRunKaraokePass({ karaokePass: 'on', karaokeModel: MEL_BAND }, 'UVR-MDX-NET-Inst_HQ_3.onnx', true),
    true
  );
  assert.equal(
    shouldRunKaraokePass({ karaokePass: 'on', karaokeModel: MDX_KARA2 }, 'model_bs_roformer_ep_317_sdr_12.9755.ckpt', true),
    true
  );
});

test('buildUvrCacheKey preserves legacy key when karaokePass is off and isolates per karaoke model when on', () => {
  const base = {
    sourceFilePath: 'C:/videos/ep10.mkv',
    size: 123456789,
    mtimeMs: 1700000000000,
    uvrModel: 'UVR-MDX-NET-Inst_HQ_3.onnx',
    speechRanges: [{ start: 10.2, end: 15.8 }]
  };

  const legacyKey = buildUvrCacheKey(base);
  const offKey = buildUvrCacheKey({ ...base, karaokePass: 'off', karaokeModel: MEL_BAND });
  const sameModelKey = buildUvrCacheKey({
    ...base,
    uvrModel: MDX_KARA2,
    karaokePass: 'on',
    karaokeModel: MDX_KARA2
  });
  const sameModelOffKey = buildUvrCacheKey({
    ...base,
    uvrModel: MDX_KARA2,
    karaokePass: 'off',
    karaokeModel: MDX_KARA2
  });
  const melBandKey = buildUvrCacheKey({ ...base, karaokePass: 'on', karaokeModel: MEL_BAND });
  const mdxKaraKey = buildUvrCacheKey({ ...base, karaokePass: 'on', karaokeModel: MDX_KARA2 });

  assert.equal(offKey, legacyKey);
  assert.equal(sameModelKey, sameModelOffKey);
  assert.notEqual(melBandKey, legacyKey);
  assert.notEqual(mdxKaraKey, legacyKey);
  assert.notEqual(melBandKey, mdxKaraKey);
});

test('pickSeparatedStemFiles extracts instrumental (backing) and vocal (lead) stems for both karaoke models', () => {
  const mdxOut = pickSeparatedStemFiles(
    [
      'speech_only_(Vocals)_UVR_MDXNET_KARA_2.wav',
      'speech_only_(Instrumental)_UVR_MDXNET_KARA_2.wav',
      'notes.txt'
    ],
    '.wav'
  );
  assert.equal(mdxOut.instFile, 'speech_only_(Instrumental)_UVR_MDXNET_KARA_2.wav');
  assert.equal(mdxOut.vocalFile, 'speech_only_(Vocals)_UVR_MDXNET_KARA_2.wav');

  const melOut = pickSeparatedStemFiles(
    [
      'speech_only_(Vocals)_mel_band_roformer_karaoke_aufr33_viperx_sdr_10.wav',
      'speech_only_(Instrumental)_mel_band_roformer_karaoke_aufr33_viperx_sdr_10.wav'
    ],
    '.wav'
  );
  assert.equal(melOut.instFile, 'speech_only_(Instrumental)_mel_band_roformer_karaoke_aufr33_viperx_sdr_10.wav');
  assert.equal(melOut.vocalFile, 'speech_only_(Vocals)_mel_band_roformer_karaoke_aufr33_viperx_sdr_10.wav');

  const empty = pickSeparatedStemFiles(['other.mp3'], '.wav');
  assert.equal(empty.instFile, null);
  assert.equal(empty.vocalFile, null);
});
