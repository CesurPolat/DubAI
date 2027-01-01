import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { DecisionRequest, DecisionResponse } from '../modules/ai/decision-client.service';
import {
  buildFullScanWindows, runTwoTierAudioJudge, scanFullDubTrackWithDecision2, type AudioJudgeRequest
} from '../modules/dubbing/audio-judge.service';
import type { DubMixGroup } from '../modules/dubbing/audio-mix.service';
import { pcm16leToWavBuffer } from '../modules/dubbing/prosody-emotion.service';
import { ConfigService, DEFAULT_STUDIO_SETTINGS } from '../services/config.service';
import { llmTraceService } from '../services/llm-trace.service';
import { usageLedger } from '../services/usage-ledger.service';

const MODEL = 'test/configured-decision-model';
const NOUL_QUESTIONS = ['has_cut_ending', 'has_foreign_leak', 'has_overlap_clash', 'has_voice_glitch'];
const group = (groupId: string, playStart: number, playEnd: number): DubMixGroup => ({
  groupId, segmentIds: [groupId], playStart, playEnd, fitStatus: 'fit', trace: { acceptReason: 'clean' }
});

function track(t: TestContext, duration: number, name = 'dub.wav') {
  const dir = mkdtempSync(join(tmpdir(), 'dub87-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  writeFileSync(file, pcm16leToWavBuffer(Buffer.alloc(duration * 16000 * 2)));
  return file;
}

function fixture(t: TestContext, groups: DubMixGroup[], duration: number): AudioJudgeRequest {
  const dubTrackPath = track(t, duration);
  writeFileSync(dubTrackPath + '.mix-manifest.json', JSON.stringify(groups));
  return {
    projectId: 'ep11', dubTrackPath, duration, autoRepair: false, maxSuspectClips: 0, randomSpotCheckCount: 0,
    segments: groups.map(({ groupId, playStart, playEnd }) => ({
      id: groupId, start: playStart, end: playEnd, speaker: 'Airi', voice: 'nova',
      originalText: 'I owe you an apology.', translatedText: 'Asıl özür benden.'
    }))
  };
}

function mockSettings(t: TestContext) {
  t.mock.method(ConfigService, 'get', () => 'sk-or-test');
  t.mock.method(ConfigService, 'getStudioSettings', () => ({
    ...DEFAULT_STUDIO_SETTINGS,
    dubbing: { ...DEFAULT_STUDIO_SETTINGS.dubbing, openRouterDecisionModel: MODEL, audioJudgeMode: 'decision-full-scan' }
  }));
  t.mock.method(usageLedger, 'record', () => {});
  t.mock.method(llmTraceService, 'record', () => {});
}

function windowResponse(overrides: DecisionResponse['answers'] = {}, truncated = false) {
  const answers = Object.fromEntries(NOUL_QUESTIONS.map((key) => [key, { type: 'noul', noul: 0.1 }]));
  return Response.json({ model: MODEL, truncated, answers: { ...answers, ...overrides } });
}

test('DUB-90 migrates legacy audio LLM config and persists the current modes', (t) => {
  let saved: unknown;
  t.mock.method(ConfigService, 'get', () => saved);
  t.mock.method(ConfigService, 'set', (_key: string, value: unknown) => { saved = value; });
  assert.equal(ConfigService.getStudioSettings().dubbing.audioJudgeMode, 'decision-hybrid');
  saved = { dubbing: { audioJudgeMode: 'audio-llm', ttsRefClipCount: 2 } };
  assert.equal(ConfigService.getStudioSettings().dubbing.audioJudgeMode, 'decision-hybrid');
  assert.equal(ConfigService.getStudioSettings().dubbing.ttsRefClipCount, 2);
  ConfigService.setStudioSettings({ dubbing: { audioJudgeMode: 'off' } });
  assert.equal(ConfigService.getStudioSettings().dubbing.audioJudgeMode, 'off');
  ConfigService.setStudioSettings({ dubbing: { audioJudgeMode: 'decision-full-scan' } });
  assert.equal(ConfigService.getStudioSettings().dubbing.audioJudgeMode, 'decision-full-scan');
});

test('DUB-87 slices overlapping windows, clips the last one and skips dialogue-free windows', () => {
  const groups = [group('opening', 1, 2), group('boundary', 12.5, 14), group('ending', 64, 65)];
  assert.deepEqual(buildFullScanWindows(groups, 65), [
    { start: 0, end: 14, groupIds: ['opening', 'boundary'] },
    { start: 12.5, end: 26.5, groupIds: ['boundary'] },
    { start: 62.5, end: 65, groupIds: ['ending'] }
  ]);
  assert.deepEqual(buildFullScanWindows([group('long', 0, 28)], 28, 8, 2).map(({ start, end }) => [start, end]),
    [[0, 8], [6, 14], [12, 20], [18, 26], [24, 28]]);
  assert.deepEqual(buildFullScanWindows([], 1440), []);
  assert.deepEqual(buildFullScanWindows(groups, 0), []);
  assert.deepEqual(buildFullScanWindows(groups, 64, 14, 14), []);
});

test('DUB-87 scans mono WAV windows with four concurrent requests and maps defects, refusals and truncation', async (t) => {
  mockSettings(t);
  const duration = 90;
  const groups = Array.from({ length: 7 }, (_, index) => group(String(index), index * 12.5 + 2, index * 12.5 + 3));
  groups.push(group('also-in-window-1', 17, 18));
  const dubTrackPath = track(t, duration);
  const vocalPath = track(t, duration, 'vocal.wav');
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, { body, signal }: RequestInit) => {
    const request: DecisionRequest = JSON.parse(String(body));
    assert.equal(request.model, MODEL);
    assert.deepEqual(Object.entries(request.questions).map(([key, question]) => [key, question.type]),
      NOUL_QUESTIONS.map(key => [key, 'noul']));
    assert.ok(Array.isArray(request.state));
    const audio = request.state.filter(part => typeof part !== 'string' && part.type === 'input_audio');
    assert.equal(audio.length, 2);
    for (const part of audio) {
      assert.equal(part.input_audio.format, 'wav');
      const wav = Buffer.from(part.input_audio.data, 'base64');
      assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
      assert.equal(wav.readUInt16LE(22), 1);
      assert.equal(wav.readUInt32LE(24), 16000);
      assert.equal(wav.readUInt32LE(40), 14 * 16000 * 2);
    }
    const index = calls++;
    peak = Math.max(peak, ++inFlight);
    await delay(20 - index, undefined, { signal: signal ?? undefined });
    inFlight--;
    if (index === 0) return windowResponse({ has_cut_ending: { type: 'noul', noul: 0.30 } });
    if (index === 1) return windowResponse({ has_foreign_leak: { type: 'noul', noul: 0.20 } });
    if (index === 2) return windowResponse({ has_overlap_clash: { type: 'noul', noul: 0.25 } });
    if (index === 3) return windowResponse({ has_voice_glitch: { type: 'noul', noul: 0.45 } });
    if (index === 4) return windowResponse({ has_foreign_leak: { type: 'refusal' } });
    if (index === 5) return windowResponse({}, true);
    return windowResponse({ has_cut_ending: { type: 'noul', noul: 0.29 } });
  });
  const result = await scanFullDubTrackWithDecision2({ groups, duration, dubTrackPath, vocalPath });
  assert.equal(peak, 4);
  assert.equal(result.windowsScanned, 7);
  assert.equal(result.flaggedWindows.length, 6);
  assert.deepEqual(result.addedGroupIds, ['0', '1', 'also-in-window-1', '2', '3', '4', '5']);
  assert.equal(result.skippedUnsupportedAudio, false);
});

test('DUB-87 surfaces clean, fitted line #202 and skips keep-original-only windows', async (t) => {
  mockSettings(t);
  const request = fixture(t, [group('202', 1, 2), group('original', 30, 31)], 32);
  request.segments[1].translatedText = '[ORİJİNAL]';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/chat/completions')) {
      calls.push('flash');
      assert.match(body.messages[0].content[0].text, /full-scan/);
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        verdict: 'shorten_retry', confidence: 0.9, reason: 'Cut ending', suggestedText: 'Özür dilerim.'
      }) } }] });
    }
    assert.match(url, /\/decisions$/);
    if (body.questions.has_voice_glitch) {
      calls.push('scan');
      return windowResponse({ has_cut_ending: { type: 'noul', noul: 0.327 } });
    }
    calls.push('clip');
    assert.match(body.state[0], /"id":"202"/);
    return windowResponse({
      voice_match: { type: 'score', score: 3.1 }, emotion_match: { type: 'score', score: 2.7 },
      verdict: { type: 'choice', choice: 'accept', probabilities: { accept: 0.56 } }
    });
  });
  const report = await runTwoTierAudioJudge({ ...request, autoRepair: true }, {}, async (repair) => {
    assert.deepEqual(repair.targetSegmentIds, ['202']);
    return { dubTrackPath: request.dubTrackPath, synthesizedIds: ['202'], patchedExisting: true };
  });
  assert.deepEqual(calls, ['scan', 'clip', 'flash']);
  assert.equal(report.selectedSuspectCount, 1);
  assert.equal(report.tier1Passed, 0);
  assert.deepEqual(report.selected[0].reasons, ['full-scan']);
  assert.deepEqual(report.fullScanAddedGroupIds, ['202']);
  assert.equal(report.fullScanWindowsCount, 1);
  assert.equal(report.fullScanFlaggedWindowCount, 1);
  assert.equal(report.fullScanSkippedUnsupportedAudio, false);
  assert.equal(report.escalatedToAudioLlmCount, 1);
  assert.equal(report.repairRounds, 1);
});

test('DUB-87 stops on an unsupported audio modality and sends normal suspects to Flash', async (t) => {
  mockSettings(t);
  const groups = Array.from({ length: 7 }, (_, index) => group(String(index), index * 12.5 + 2, index * 12.5 + 3));
  groups[0].needsReview = true;
  const request = fixture(t, groups, 90);
  for (const status of [400, 415]) {
    let decisions = 0;
    let flash = 0;
    const router = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/decisions')) {
        decisions++;
        assert.ok(JSON.parse(String(init.body)).questions.has_voice_glitch);
        return Response.json({ error: { message: 'This model does not support input_audio.' } }, { status });
      }
      flash++;
      return Response.json({ choices: [{ message: { content: '{"verdict":"accept","confidence":0.9,"reason":"Clean"}' } }] });
    });
    const result = await scanFullDubTrackWithDecision2({ ...request, groups });
    assert.deepEqual(result, { windowsScanned: 0, flaggedWindows: [], addedGroupIds: [], skippedUnsupportedAudio: true });
    assert.equal(decisions, 4);
    const report = await runTwoTierAudioJudge({ ...request, maxSuspectClips: 1 });
    assert.equal(decisions, 8);
    assert.equal(flash, 1);
    assert.equal(report.fullScanSkippedUnsupportedAudio, true);
    assert.equal(report.fullScanWindowsCount, 0);
    assert.equal(report.advice[0].source, 'audio-llm');
    router.mock.restore();
  }
});

test('DUB-87 propagates external cancellation and leaves later windows unrequested', async (t) => {
  mockSettings(t);
  const groups = Array.from({ length: 7 }, (_, index) => group(String(index), index * 12.5 + 2, index * 12.5 + 3));
  const dubTrackPath = track(t, 90);
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, { signal }: RequestInit) => {
    if (++calls === 4) controller.abort(new Error('QA cancelled'));
    await delay(5000, undefined, { signal: signal ?? undefined });
    return windowResponse();
  });
  await assert.rejects(scanFullDubTrackWithDecision2({ groups, duration: 90, dubTrackPath, signal: controller.signal }), /QA cancelled/);
  assert.equal(calls, 4);
});
