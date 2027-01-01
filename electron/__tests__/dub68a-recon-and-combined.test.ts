import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { CombinedBatchContext, CombinedBatchItem, CombinedLineResult, TranslationContextWindow, TranslationInputItem } from '../modules/ai/ai.types';
import { CombinedPipelineService, type CombinedEpisodeRequest } from '../modules/dubbing/combined-pipeline.service';
import type { DiarizationService } from '../modules/dubbing/diarization.service';
import type { DubbingContext } from '../modules/dubbing/dubbing-context';
import {
  formatEpisodeBriefForPrompt, maxToolRounds, runEpisodeRecon,
  type EpisodeBrief, type EpisodeReconChatRequest, type ReconAssistantMessage
} from '../modules/dubbing/episode-recon.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS, DEFAULT_TRANSLATION_RULES } from '../services/config.service';
import { GptService } from '../services/gpt.service';
import { llmTraceService } from '../services/llm-trace.service';
import { usageLedger } from '../services/usage-ledger.service';

beforeEach((t) => {
  assert('mock' in t);
  t.mock.method(ConfigService, 'getStudioSettings', () => DEFAULT_STUDIO_SETTINGS);
  t.mock.method(ConfigService, 'getTranslationRules', () => DEFAULT_TRANSLATION_RULES);
});

const brief: EpisodeBrief = {
  episodeSummary: 'Ayla depoya gider ve nöbetçiden yardım ister.',
  characters: [{ canonicalName: 'Ayla Kaya', voiceAgeMode: 'single', firstAppearanceSec: 3,
    speakingNotes: 'Sakin konuşur', addressRules: 'Nöbetçiye siz der' }],
  scenes: [{ startSec: 3, endSec: 21, title: 'Depoda', presentCharacters: ['Ayla Kaya'] }],
  glossary: [{ source: 'South Gate', target: 'Güney Kapısı' }],
  toolCallTrace: [],
  userFeedbackNotes: ['Kapı adı sabit kalsın.'],
  generatedAt: 42
};
const jsonBrief = (): ReconAssistantMessage => ({ role: 'assistant', content: JSON.stringify(brief) });
const toolCall = (id: string, name: string, args: Record<string, unknown>) =>
  ({ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } });
const segment = (id: string, text = `Open the door, number ${id}!`, start = Number(id) * 3 || 0, end = start + 2) =>
  ({ id, text, start, end });
const makeLine = (id: string, speaker = 'Ayla Kaya', voice = 'nova', translatedText = `Aç ${id}!`): CombinedLineResult =>
  ({ id, speaker, voice, speakingStyle: 'Speak calmly', speakerReason: 'Sahnedeki nöbetçi yanıtı', translatedText });

test('Episode Recon refines LN search and replays all matching tool replies before building the brief', async () => {
  const rounds: EpisodeReconChatRequest[] = [];
  const search = async (query: string, volumeTag: string | undefined, limit: number) => {
    assert.equal(volumeTag, 'V02');
    assert.ok(limit <= 6);
    return query === 'South Gate' ? [{
      chunkId: 'a', docId: 'b', docTitle: 'Vol 2', text: 'Ayla requested help.', score: 1, mode: 'bm25' as const
    }] : [];
  };
  const result = await runEpisodeRecon({
    segments: Array.from({ length: 420 }, (_, i) => segment(String(i), `Line ${i} addressed to Ayla Kaya.`)),
    volumeTag: 'V02', seriesNotes: 'Kapı adlarını koru.', userFeedbackNotes: ['Bu bölümde sen de.']
  }, {
    searchLn: search,
    lookupWiki: (query, limit) => {
      assert.equal(query, 'Ayla Kaya');
      assert.equal(limit, 2);
      return [{ title: 'Ayla Kaya', type: 'character', gender: 'female', aliases: [], appearance: '',
        summary: 'Guard', personality: '', relations: [], refImagePath: 'local-file.png' }];
    },
    chat: async (request) => {
      rounds.push(request);
      if (rounds.length === 1) return { role: 'assistant', content: null, tool_calls: [toolCall('ln1', 'search_ln', { query: 'Gate' })] };
      if (rounds.length === 2) return { role: 'assistant', content: null, tool_calls: [
        toolCall('ln2', 'search_ln', { query: 'South Gate', topK: 99 }),
        toolCall('wiki', 'lookup_wiki', { query: 'Ayla Kaya', limit: 2 })
      ], reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }] };
      return jsonBrief();
    }
  });

  assert.deepEqual(rounds[0].tools?.map(({ function: fn }) => fn.name), ['search_ln', 'lookup_wiki']);
  const promptInput = JSON.parse(rounds[0].messages[1].content!);
  assert.equal(promptInput.seriesNotes, 'Kapı adlarını koru.');
  assert.equal(promptInput.subtitles.count, 420);
  assert.equal(promptInput.subtitles.samples.length, 420);
  assert.deepEqual(promptInput.subtitles.samples[0], [1, 0, 'Line 0 addressed to Ayla Kaya.']);
  assert.match(JSON.stringify(promptInput.subtitles.samples.at(-1)), /Line 419/);
  assert.ok(promptInput.subtitles.nameCandidates.includes('Ayla Kaya'));
  const replies = rounds[2].messages.filter((message) => message.role === 'tool');
  assert.deepEqual(replies.map((reply) => reply.tool_call_id), ['ln1', 'ln2', 'wiki']);
  assert.ok(replies.every((reply) => !reply.content.includes('local-file.png')));
  assert.deepEqual(result.toolCallTrace, [
    { tool: 'search_ln', query: 'Gate', hitCount: 0 },
    { tool: 'search_ln', query: 'South Gate', hitCount: 1 },
    { tool: 'lookup_wiki', query: 'Ayla Kaya', hitCount: 1 }
  ]);
  assert.deepEqual(result.userFeedbackNotes, ['Bu bölümde sen de.']);
  assert.equal(result.scenes[0].title, 'Depoda');
  assert.ok(result.generatedAt > 42);
});

test('Recon executes at most five tool rounds and falls back to plain JSON if tools are ignored or rejected', async () => {
  const choices: Array<string | undefined> = [];
  let executed = 0;
  const result = await runEpisodeRecon({ segments: [segment('1')] }, {
    searchLn: async () => { executed++; return []; },
    chat: async ({ tools, tool_choice }) => {
      choices.push(tool_choice);
      return tools
        ? { role: 'assistant', content: null, tool_calls: [toolCall('ln-' + choices.length, 'search_ln', { query: 'Gate' })] }
        : jsonBrief();
    }
  });
  assert.equal(executed, 5);
  assert.equal(result.toolCallTrace.length, maxToolRounds);
  assert.deepEqual(choices, [...Array<string>(5).fill('auto'), 'none', undefined]);

  const requests: EpisodeReconChatRequest[] = [];
  const fallback = await runEpisodeRecon({ segments: [segment('1')] }, {
    lookupWiki: () => [],
    chat: async (request) => {
      requests.push(request);
      if (request.tools) throw new Error('openrouter (404): No endpoints found that support tool use');
      return jsonBrief();
    }
  });
  assert.equal(fallback.episodeSummary, brief.episodeSummary);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].tools, undefined);
  assert.deepEqual(fallback.toolCallTrace, []);

  let direct = 0;
  await runEpisodeRecon({ segments: [segment('1')] }, {
    lookupWiki: () => { throw new Error('Unexpected search'); },
    chat: async () => { direct++; return jsonBrief(); }
  });
  assert.equal(direct, 1);
});

test('Recon passes an error reply for invalid tool arguments and permits no unlisted tools', async () => {
  const result = await runEpisodeRecon({ segments: [segment('1')] }, {
    lookupWiki: () => assert.fail('Unexpected lookup'),
    chat: async ({ messages }) => {
      const replies = messages.filter((message) => message.role === 'tool');
      if (replies.length) {
        assert.match(replies[0].content, /Unknown tool/);
        assert.match(replies[1].content, /nonempty query/);
        return jsonBrief();
      }
      return { role: 'assistant', content: null, tool_calls: [
        toolCall('unknown', 'read_file', { path: 'never' }), toolCall('empty', 'lookup_wiki', { query: ' ' })
      ] };
    }
  });
  assert.deepEqual(result.toolCallTrace, []);
});

test('episode brief prompt includes feedback, delivery, address rules, scenes and glossary within its budget', () => {
  const result = formatEpisodeBriefForPrompt({
    ...brief,
    characters: Array(80).fill(brief.characters[0]),
    glossary: Array(80).fill({ ...brief.glossary[0], note: 'x'.repeat(200) }),
    scenes: Array(80).fill(brief.scenes[0]),
    toolCallTrace: [{ tool: 'search_ln', query: 'Do not include this query', hitCount: 1 }]
  });
  assert.match(result, /^User feedback.*\nKapı adı sabit kalsın/);
  for (const text of ['Ayla Kaya [single, 3s]', 'Nöbetçiye siz der', 'Depoda', 'South Gate → Güney Kapısı']) {
    assert.ok(result.includes(text));
  }
  assert.ok(!result.includes('Do not include this query'));
  assert.ok(result.length < 6500);
});

type AcousticHint = { clusterId?: string; pitchHz?: number; energyHint?: 'quiet' | 'normal' | 'loud'; prosodyHint?: string; audioEmotion?: string };
type TranslationCall = { items: TranslationInputItem[]; context: TranslationContextWindow };

function fixture(options: {
  analyze: (items: CombinedBatchItem[], context: CombinedBatchContext) => CombinedLineResult[];
  acoustics?: Record<string, AcousticHint>;
  translate?: (call: TranslationCall) => Record<string, string>;
  recon?: () => ReconAssistantMessage;
}) {
  const combinedCalls: Array<{ items: CombinedBatchItem[]; context: CombinedBatchContext }> = [];
  const translationCalls: TranslationCall[] = [];
  const controller = new AbortController();
  let jobEnded = 0;
  let reconCalls = 0;
  const ctx = {
    cleanSubtitleText: (text: string) => text,
    beginJob: () => controller,
    endJob: () => jobEnded++,
    waitIfPaused: async () => {},
    runWithRateLimitRetry: (fn: () => Promise<unknown>) => fn(),
    emitProgress: () => {},
    seriesBrainService: {
      getSeries: () => ({ notes: 'Bu seride nöbetçiye siz denir.' }),
      buildAnimeCastContext: () => [{ name: 'Ayla Kaya', aliases: ['Ayla'], gender: 'female', ageGroup: 'adult' }],
      searchWiki: () => [],
      queryRag: async () => []
    },
    gptService: {
      setActiveUsageContext: () => {},
      requestEpisodeReconChat: async () => {
        reconCalls++;
        return options.recon?.() ?? assert.fail('Supplied brief should bypass Recon');
      },
      analyzeAndTranslateCombinedBatch: async (items: CombinedBatchItem[], context: CombinedBatchContext) => {
        combinedCalls.push({ items, context });
        return options.analyze(items, context);
      },
      translateBatch: async (items: TranslationInputItem[], _source: string, _target: string,
        _signal: AbortSignal, context: TranslationContextWindow) => {
        const call = { items, context };
        translationCalls.push(call);
        return options.translate?.(call) ?? {};
      }
    }
  } as unknown as DubbingContext;
  const diarization = {
    saveClusterVoiceprints: () => {},
    prepareEpisodeAcoustics: async (_req: CombinedEpisodeRequest, segments: CombinedEpisodeRequest['segments']) => ({
      diarization: options.acoustics ? {
        segments: options.acoustics,
        clusters: [{ clusterId: 'SPK_1', medianPitchHz: 230 }]
      } : null,
      enriched: segments.map((item) => ({ ...item, ...options.acoustics?.[item.id] }))
    })
  } as unknown as Pick<DiarizationService, 'prepareEpisodeAcoustics' | 'saveClusterVoiceprints'>;
  return { pipeline: new CombinedPipelineService(ctx, diarization), combinedCalls, translationCalls,
    reconCalls: () => reconCalls, jobEnded: () => jobEnded };
}

function request(segments: CombinedEpisodeRequest['segments']): CombinedEpisodeRequest {
  return { segments, sourceLang: 'en', targetLang: 'tr', seriesId: 'series', episodeBrief: brief };
}

test('Combined sends a single initial pass and refreshes only CAM++ speaker changes, excluding voice-only changes', async () => {
  const f = fixture({
    acoustics: Object.fromEntries(['1', '2', '3', '4'].map((id) => [id, { clusterId: 'SPK_1', pitchHz: 230 }])),
    analyze: (items) => items.map(({ id }) =>
      makeLine(id, id === '2' ? 'Elif' : 'Ayla Kaya', id === '3' ? 'shimmer' : 'nova')),
    translate: ({ items, context }) => {
      assert.deepEqual(items.map(({ id, speaker }) => [id, speaker]), [['2', 'Ayla Kaya']]);
      assert.equal(context.previous?.[0].id, '1');
      assert.equal(context.next?.[0].id, '3');
      assert.equal(context.speakerRefresh?.[0].previousSpeaker, 'Elif');
      assert.equal(context.speakerRefresh?.[0].previousTranslation, 'Aç 2!');
      assert.match(context.episodeBriefPrompt!, /Kapı adı sabit kalsın/);
      assert.match(context.seriesNotes!, /nöbetçiye siz/);
      return { '2': 'Açar mısınız?', '3': 'Ignore unsolicited ID' };
    }
  });
  const result = await f.pipeline.runCombinedAnalyzeAndTranslate(request(['1', '2', '3', '4'].map((id) => segment(id))));
  assert.equal(f.combinedCalls.length, 1);
  assert.equal(f.translationCalls.length, 1);
  assert.equal(f.reconCalls(), 0);
  assert.equal(f.jobEnded(), 1);
  assert.deepEqual(result.speakerChangedIds, ['2']);
  assert.deepEqual(result.lines.map(({ translatedText }) => translatedText), ['Aç 1!', 'Açar mısınız?', 'Aç 3!', 'Aç 4!']);
  assert.ok(result.lines.every(({ speaker, voice }) => speaker === 'Ayla Kaya' && voice === 'nova'));
  assert.match(result.lines[1].speakerReason, /CAM\+\+/);
});

test('Combined reuses DUB-66 speaker hygiene and DUB-53 quality gates after the delta pass', async () => {
  const f = fixture({
    recon: jsonBrief,
    analyze: () => [
      makeLine('age', 'Child Ayla', 'shimmer', 'Açın-- lütfen.'),
      makeLine('canon', 'Ayla Kaya'),
      makeLine('fantasy', 'Ayla Kaya', 'nova', 'Sharu meldin. Revok tashel. Naur belis.'),
      makeLine('quick', 'Ayla Kaya', 'nova', 'Sana çok önemli bir şey söylemem gerekiyor.'),
      makeLine('song', 'OP', 'echo', 'Çevrilmiş jenerik')
    ],
    translate: ({ items, context }): Record<string, string> => {
      if (context.speakerRefresh) {
        assert.deepEqual(items.map(({ id }) => id), ['age']);
        return { age: 'Açın-- lütfen.' };
      }
      assert.deepEqual(context.qualityRetry?.map(({ id, issues }) => [id, issues]), [
        ['age', ['dangling-dash']],
        ['fantasy', ['source-copy']],
        ['quick', ['cps-overflow']]
      ]);
      return { quick: 'Sana sözüm var.' };
    }
  });
  const req = request([
    segment('age'), segment('canon'), segment('fantasy', 'Sharu meldin. Revok tashel. Naur belis.', 6, 9),
    segment('quick', 'I have something important to tell you', 9, 10), segment('song', '[Opening song]')
  ]);
  const result = await f.pipeline.runCombinedAnalyzeAndTranslate({ ...req, episodeBrief: undefined });
  assert.equal(f.reconCalls(), 1);
  assert.deepEqual(result.speakerChangedIds, ['age']);
  assert.equal(f.translationCalls.length, 2);
  assert.deepEqual(result.lines.map(({ speaker, translatedText }) => [speaker, translatedText]), [
    ['Ayla Kaya', 'Açın... lütfen.'], ['Ayla Kaya', 'Aç canon!'], ['Ayla Kaya', '[ORİJİNAL]'],
    ['Ayla Kaya', 'Sana sözüm var.'], ['OP', '[ORİJİNAL]']
  ]);
  assert.equal(result.lines[0].voice, 'nova');
});

test('missing-ID retries preserve order and later batches receive the preceding six lines and injected feedback', async () => {
  let attempted = false;
  const f = fixture({
    analyze: (items) => {
      if (attempted) return items.map(({ id }) => makeLine(id));
      attempted = true;
      return [makeLine('unrequested'), ...items.filter(({ id }) => id !== '2').map(({ id }) => makeLine(id))].reverse();
    }
  });
  const input = Array.from({ length: 31 }, (_, i) => segment(String(i + 1)));
  const result = await f.pipeline.runCombinedAnalyzeAndTranslate(request(input), {
    onBatchDone: ({ batchIndex }) => batchIndex === 0 ? { userFeedbackNotes: ['Amirine siz diye hitap et.'] } : undefined
  });
  assert.deepEqual(f.combinedCalls.map(({ items }) => items.length), [28, 1, 3]);
  assert.equal(f.combinedCalls[1].items[0].id, '2');
  assert.deepEqual(f.combinedCalls[1].context.previousLines?.map(({ id }) => id), ['1']);
  assert.deepEqual(f.combinedCalls[2].context.previousLines?.map(({ id }) => id), ['23', '24', '25', '26', '27', '28']);
  assert.ok(f.combinedCalls[2].context.userFeedbackNotes?.includes('Amirine siz diye hitap et.'));
  assert.ok(result.episodeBrief.userFeedbackNotes.includes('Amirine siz diye hitap et.'));
  assert.deepEqual(result.lines.map(({ id }) => id), input.map(({ id }) => id));
  assert.equal(f.translationCalls.length, 0);
});

test('Combined resumes from persisted batches with no repeated model calls and keeps the neighbor context', async () => {
  const input = Array.from({ length: 31 }, (_, i) => segment(String(i + 1)));
  const savedBatches: import('../modules/dubbing/combined-pipeline.service').CombinedBatchProgress[] = [];
  const original = fixture({ analyze: (items) => items.map(({ id }) => makeLine(id)) });
  await assert.rejects(original.pipeline.runCombinedAnalyzeAndTranslate(request(input), {
    onBatchDone: (batch) => {
      savedBatches.push(batch);
      throw new Error('paused at batch boundary');
    }
  }), /paused at batch boundary/);

  const resumed = fixture({ analyze: (items) => items.map(({ id }) => makeLine(id)) });
  const result = await resumed.pipeline.runCombinedAnalyzeAndTranslate(request(input), { completedBatches: savedBatches });
  assert.deepEqual(resumed.combinedCalls[0].items.map(({ id }) => id), ['29', '30', '31']);
  assert.deepEqual(resumed.combinedCalls[0].context.previousLines?.map(({ id }) => id), ['23', '24', '25', '26', '27', '28']);
  assert.equal(resumed.combinedCalls.length, 1);
  assert.deepEqual(result.lines.map(({ id }) => id), input.map(({ id }) => id));
});

test('aborting while the caller inspects a batch stops the pipeline and releases the job', async () => {
  const controller = new AbortController();
  const f = fixture({ analyze: (items) => items.map(({ id }) => makeLine(id)) });
  await assert.rejects(f.pipeline.runCombinedAnalyzeAndTranslate(
    request(Array.from({ length: 29 }, (_, i) => segment(String(i + 1)))),
    { signal: controller.signal, onBatchDone: () => {
      controller.abort();
      return new Promise(() => {});
    } }
  ), { name: 'AbortError' });
  assert.equal(f.combinedCalls.length, 1);
  assert.equal(f.translationCalls.length, 0);
  assert.equal(f.jobEnded(), 1);
});

test('GptService sends per-line acoustic context and records Combined LLM usage and trace', async (t) => {
  t.mock.method(ConfigService, 'get', (key: string) => {
    if (key === 'aiProvider') return 'openrouter';
    if (key === 'openRouterToken') return 'sk-or-v1-mock';
    return undefined;
  });
  const trace = t.mock.method(llmTraceService, 'record', (_entry: Parameters<typeof llmTraceService.record>[0]) => {});
  const ledger = t.mock.method(usageLedger, 'record', (_entry: Parameters<typeof usageLedger.record>[0]) => {});
  const mockedFetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const prompt = body.messages[0].content;
    assert.match(prompt, /Quiet means low measured volume/);
    assert.match(prompt, /Whisper only with independent evidence/);
    assert.match(prompt, /\[ORİJİNAL\]/);
    assert.match(prompt, /Double hyphens|double hyphens/);
    assert.match(prompt, /Feedback from the test/);
    const payload = JSON.parse(body.messages[1].content);
    assert.deepEqual(Object.entries(payload.items[0]).filter(([key]) =>
      ['voiceCluster', 'pitchHz', 'energyHint', 'prosodyHint', 'audioEmotion'].includes(key)), [
      ['voiceCluster', 'SPK_7'], ['pitchHz', 228], ['energyHint', 'quiet'],
      ['prosodyHint', 'steady'], ['audioEmotion', 'sad']
    ]);
    assert.equal(payload.previousLines.length, 6);
    assert.equal(payload.items[0].genderHint, 'female or child');
    assert.equal(payload.items[1].genderHint, 'female');
    assert.equal(payload.items[1].pitchHz, 243);
    assert.equal(payload.items[1].voiceCluster, undefined);
    assert.equal(payload.items[1].matchedVoiceprint, undefined);
    assert.ok(payload.items[0].maxChars > 0);
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ lines: [makeLine('a'), makeLine('b'), makeLine('unrequested')] }) } }],
      usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160, cost: 0.01 }
    });
  });
  const service = new GptService();
  service.setActiveUsageContext({ projectId: 'combined-test' });
  const result = await service.analyzeAndTranslateCombinedBatch([{
    ...segment('a'), clusterId: 'SPK_7', pitchHz: 228, energyHint: 'quiet', prosodyHint: 'steady', audioEmotion: 'sad'
  }, {
    ...segment('b', 'Rudy!', 3, 3.5), clusterId: 'SPK_7', matchedSpeaker: 'Child Roxy',
    pitchHz: 242.6, audioGenderHint: 'female'
  }], {
    sourceLang: 'en', targetLang: 'tr', episodeBrief: brief, userFeedbackNotes: ['Feedback from the test'],
    previousLines: Array(8).fill({ id: 'previous', speaker: 'Ayla', voice: 'nova', original: 'Yes', translated: 'Evet' })
  });
  assert.equal(mockedFetch.mock.callCount(), 1);
  assert.deepEqual(result, [makeLine('a'), makeLine('b')]);
  assert.equal(trace.mock.calls[0].arguments[0].stage, 'combined');
  assert.deepEqual(trace.mock.calls[0].arguments[0].segmentIds, ['a', 'b']);
  assert.equal(ledger.mock.calls[0].arguments[0].op, 'combined');
  assert.equal(ledger.mock.calls[0].arguments[0].totalTokens, 160);
});

