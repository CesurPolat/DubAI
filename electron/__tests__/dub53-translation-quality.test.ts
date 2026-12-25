import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigService, DEFAULT_TRANSLATION_RULES } from '../services/config.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import {
  TranslationService,
  detectTranslationQualityIssues,
  pickBetterTranslation,
  runPostTranslationQualityGate
} from '../modules/dubbing/translation.service';

const oldKeepNonverbalPrompt = [
  'KEEP ORIGINAL AUDIO (NON-VERBAL, SONGS & PREVIEWS): Return literally "[ORİJİNAL]" as translatedText in ALL of these cases:',
  '(a) PURELY short non-verbal vocalizations, grunts, gasps, sighs, laughs ("Huh?", "Eh?", "Uh...", "Hmm", "Hmph!", "Tch", "Ugh", "Agh", "Whoa", "Haha", "Hehe", "[sighs]", "(gasps)", "...").',
  '(b) SONG LYRICS — Opening (OP), Ending (ED), insert songs, or speaker "OP"/"ED". NEVER translate song lyrics!',
  '(c) NEXT-EPISODE PREVIEW / META MARKERS ("Preview", "Next time", "ED START", "OP START").',
  'Do NOT use "[ORİJİNAL]" for meaningful dialogue words like "No!", "Wait!", "Why?", "What?!", "Stop!", "Hey!".'
].join(' ');

test('keeps fictional and intentionally untranslated speech in the original audio', () => {
  const rule = DEFAULT_TRANSLATION_RULES.find(({ id }) => id === 'keep-nonverbal')!;
  assert.match(rule.description, /kurmaca\/fantastik/);
  assert.match(rule.promptText, /\(d\) UNTRANSLATED FANTASY.*Return "\[ORİJİNAL\]"/);
});

test('migrates the saved keep-nonverbal default and preserves edited prompts and enabled state', (t) => {
  const rule = DEFAULT_TRANSLATION_RULES.find(({ id }) => id === 'keep-nonverbal')!;
  const saved = { ...rule, enabled: false, promptText: oldKeepNonverbalPrompt };
  t.mock.method(ConfigService, 'get', () => [saved]);
  const readRule = () => ConfigService.getTranslationRules().find(({ id }) => id === rule.id);
  assert.equal(readRule()?.promptText, rule.promptText);
  assert.equal(readRule()?.enabled, false);
  saved.promptText = 'Keep only unintelligible speech in the original audio.';
  assert.equal(readRule()?.promptText, saved.promptText);
});

function line(id: string, sourceText: string, translatedText: string, durationSec = 3) {
  return { id, sourceText, text: sourceText, translatedText, durationSec, start: 0, end: durationSec };
}

test('flags overflow and double dashes while respecting duration, CPS, and tag boundaries', () => {
  const lines = [
    line('fast', 'Hurry!', 'Hemen buradan git.', 0.5),
    line('short', 'Yes!', 'Evet!', 0.3),
    line('brief', 'Right here!', 'Hemen buradan git.', 0.3),
    line('exact', 'Go!', '123456789012345678', 1),
    line('tags', 'Do it!', '[whispers] Haydi!', 0.4),
    line('dash', 'Come here!', 'Buraya gel-- lütfen.')
  ];
  assert.deepEqual([...detectTranslationQualityIssues(lines)], [
    ['fast', ['cps-overflow']],
    ['dash', ['dangling-dash']]
  ]);
  assert.deepEqual(detectTranslationQualityIssues([lines[0]], { maxCps: 40 }), new Map());
});

test('flags copied source text by word or letter count and allows short names and same-language text', () => {
  const lines = [
    line('words', 'You and me?', '  YOU, and me! '),
    line('letters', 'Hocuspocusmagic', 'Hocuspocusmagic!'),
    line('name', 'Rudeus!', 'Rudeus!'),
    line('short', 'OK', 'OK'),
    line('numbers', '123456789012345', '123456789012345')
  ];
  assert.deepEqual([...detectTranslationQualityIssues(lines)], [
    ['words', ['source-copy']],
    ['letters', ['source-copy']]
  ]);
  assert.deepEqual(detectTranslationQualityIssues(lines, { sameLanguage: true }), new Map());
});

test('flags only the later duplicate on distinct consecutive sources and skips keep-original lines', () => {
  const lines = [
    line('first', 'Wait up!', 'Biraz beni bekle!'),
    line('shifted', 'Keep walking.', 'Biraz beni bekle.'),
    line('repeated-source', 'Keep walking!', 'Biraz beni bekle.'),
    line('original', '[ORİJİNAL]', '[ORİJİNAL]', 0.4),
    line('after-original', 'It has stopped.', 'Biraz beni bekle!')
  ];
  assert.deepEqual([...detectTranslationQualityIssues(lines)], [['shifted', ['line-shift']]]);
});

test('accepts a cleaner or at least 10% shorter overflow retry and rejects empty or worse candidates', () => {
  const original = 'Orada oturup biraz daha bekle.';
  const pick = (candidate: string) => pickBetterTranslation(original, candidate, 1, 'Wait there!', false);
  assert.equal(pick('Orada bekle.'), 'Orada bekle.');
  assert.equal(pick('Orada biraz daha bekle.'), 'Orada biraz daha bekle.');
  assert.equal(pick('Orada oturup biraz daha bekle'), original);
  assert.equal(pick('Orada oturup daha çok bekle--'), original);
  assert.equal(pick('  '), original);
  assert.equal(pick('[whispers]'), original);
});

test('retries only flagged lines with immediate neighbors and applies only improvements', async () => {
  const lines = [
    line('before', 'Good morning!', 'Günaydın!'),
    line('dash', 'I have to go.', 'Hemen gitmem gerek--'),
    line('middle', 'See you later!', 'Sonra görüşürüz!'),
    line('shift', 'It is time to leave.', 'Sonra görüşürüz.'),
    line('after', 'Good night!', 'İyi geceler!')
  ];
  const signal = new AbortController().signal;
  let calls = 0;
  const improved = await runPostTranslationQualityGate(lines, {
    signal,
    sameLanguage: false,
    translateBatch: async (targets, context, retrySignal) => {
      calls++;
      assert.equal(retrySignal, signal);
      assert.deepEqual(targets.map(({ id }) => id), ['dash', 'shift']);
      assert.deepEqual(context.previous?.map(({ id, translated }) => [id, translated]), [
        ['before', 'Günaydın!'], ['middle', 'Sonra görüşürüz!']
      ]);
      assert.deepEqual(context.next?.map(({ id }) => id), ['middle', 'after']);
      assert.deepEqual(context.qualityRetry?.map(({ id, issues }) => [id, issues]), [
        ['dash', ['dangling-dash']], ['shift', ['line-shift']]
      ]);
      return { dash: 'Gitmem gerek.', shift: 'Sonra görüşürüz!', before: 'Selam!' };
    }
  });
  assert.equal(calls, 1);
  assert.deepEqual(improved, [{ id: 'dash', translatedText: 'Gitmem gerek.' }]);
  assert.equal(lines[1].translatedText, 'Hemen gitmem gerek--');
});

test('rejects a candidate that would duplicate the following line', async () => {
  const improved = await runPostTranslationQualityGate([
    line('dash', 'I am leaving now.', 'Artık gidiyorum--'),
    line('next', 'I will be right back.', 'Hemen döneceğim.')
  ], {
    sameLanguage: false,
    signal: new AbortController().signal,
    translateBatch: async () => ({ dash: 'Hemen döneceğim!' })
  });
  assert.deepEqual(improved, [{ id: 'dash', translatedText: 'Artık gidiyorum...' }]);
});

test('caps retry batches, warns on failure and continues with the next batch', async (t) => {
  const lines = Array.from({ length: 21 }, (_, index) =>
    line(String(index), 'Keep walking.', 'Yürümeye devam et--')
  );
  const warn = t.mock.method(console, 'warn', () => {});
  const calls: number[] = [];
  const improved = await runPostTranslationQualityGate(lines, {
    sameLanguage: false,
    signal: new AbortController().signal,
    translateBatch: async (targets, context) => {
      calls.push(targets.length);
      if (calls.length === 1) {
        assert.equal(context.next?.[0].id, '18');
        throw new Error('provider unavailable');
      }
      assert.equal(context.previous?.[0].id, '17');
      return { 18: 'Yürümeye devam et.' };
    }
  });
  assert.deepEqual(calls, [18, 3]);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(improved, lines.map(({ id }) => ({
    id, translatedText: id === '18' ? 'Yürümeye devam et.' : 'Yürümeye devam et...'
  })));
});

test('propagates cancellation during a retry without warning or sending another batch', async (t) => {
  const controller = new AbortController();
  const warn = t.mock.method(console, 'warn', () => {});
  await assert.rejects(runPostTranslationQualityGate([
    line('dash', 'I am leaving now.', 'Artık gidiyorum--')
  ], {
    sameLanguage: false,
    signal: controller.signal,
    translateBatch: async () => {
      controller.abort();
      return { dash: 'Artık gidiyorum.' };
    }
  }), { name: 'AbortError' });
  assert.equal(warn.mock.callCount(), 0);
});

test('publishes the improved translation before completion and returns it to the caller', async (t) => {
  t.mock.method(ConfigService, 'get', () => undefined);
  const controller = new AbortController();
  const events: unknown[] = [];
  const ctx = {
    beginJob: () => controller,
    endJob: () => events.push('ended'),
    cleanSubtitleText: (text: string) => text,
    waitIfPaused: async () => {},
    runWithRateLimitRetry: (operation: () => Promise<unknown>) => operation(),
    emitProgress: (_stage: string, _label: string, progress: number) => events.push(progress),
    emitTranslationBatch: (batch: unknown) => events.push(batch),
    gptService: {
      setActiveUsageContext: () => {},
      translateBatch: async (_items: unknown, _source: string, _target: string, _signal: AbortSignal, context: { qualityRetry?: unknown }) =>
        ({ dialogue: context.qualityRetry ? 'Gitmem gerek.' : 'Gitmem gerek--' })
    }
  } as unknown as DubbingContext;
  const result = await new TranslationService(ctx).translateSegments({
    sourceLang: 'en',
    targetLang: 'tr',
    segments: [{ id: 'dialogue', originalText: 'I have to go.', start: 0, end: 2 }]
  });
  assert.deepEqual(result, [{ id: 'dialogue', translatedText: 'Gitmem gerek.' }]);
  assert.deepEqual(events.slice(-5), [
    [{ id: 'dialogue', translatedText: 'Gitmem gerek--' }],
    97,
    result,
    100,
    'ended'
  ]);
});
