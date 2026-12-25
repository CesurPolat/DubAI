import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { FALLBACK_OPENROUTER_STT_MODELS } from '../../shared/studio-presets';
import { SetupService } from '../services/setup.service';
import {
  SETTINGS_SEARCH_ENTRIES,
  filterSettingsSearchEntries
} from '../../src/app/features/settings/settings-search.utils';

const searchIds = (query: string) => filterSettingsSearchEntries(SETTINGS_SEARCH_ENTRIES, query).map(({ id }) => id);

test('settings search matches both catalog languages and folds Turkish letters', () => {
  assert.deepEqual(searchIds(' HİZ '), searchIds('hız'));
  assert.ok(searchIds('hiz').includes('translation-speed'));
  assert.deepEqual(searchIds('sure'), searchIds('süre'));
  assert.ok(searchIds('süre').includes('snap-duration'));
  const entry = { titles: ['Çakışan Konuşmacı Ölçümü: Örtüşme ve Geçiş Boşluğu'] };
  assert.deepEqual(filterSettingsSearchEntries([entry], 'CAKISAN konusmaci olcumu ortusme ve gecis boslugu'), [entry]);
});

test('settings search finds STT and overlap settings by technical terms', () => {
  assert.ok(searchIds('whisper').includes('faster-whisper'));
  assert.ok(searchIds('whisper').includes('stt-engine'));
  assert.ok(searchIds('mossformer').includes('overlap-separation'));
  assert.ok(searchIds('mossformer').includes('clearvoice'));
  assert.ok(searchIds('stt').includes('openrouter-stt'));
  assert.ok(searchIds('stt').includes('stt-settings'));
  assert.deepEqual(searchIds('Faster Whisper'), searchIds('faster-whisper'));
});

test('settings search ranks exact and partial title matches above keyword and description matches', () => {
  const keywordMatch = { titles: ['Engine'], keywords: 'whisper' };
  const descriptionMatch = { titles: ['Local STT'], description: 'Run Whisper locally' };
  const containsMatch = { titles: ['Faster Whisper'] };
  const prefixMatch = { titles: ['Whisper Engine'] };
  const exactMatch = { titles: ['Whisper'] };
  const entries = [keywordMatch, descriptionMatch, containsMatch, prefixMatch, exactMatch];

  assert.deepEqual(filterSettingsSearchEntries(entries, 'whisper'), [
    exactMatch, prefixMatch, containsMatch, keywordMatch, descriptionMatch
  ]);
  assert.deepEqual(filterSettingsSearchEntries(entries, 'locally whisper'), [descriptionMatch]);
});

test('settings search returns no results for blank, punctuation-only or unmatched queries', () => {
  for (const query of ['', '   ', ' - / ', 'no-matching-setting']) {
    assert.deepEqual(searchIds(query), [], query);
  }
});

test('every indexed setting has a unique ID, two titles and a valid section or Studio tab', () => {
  const expectedSections = ['ai', 'general', 'rules', 'studio', 'system'];
  const expectedTabs = ['dubbing', 'rag', 'speaker', 'translation', 'uvr'];
  const ids = new Set<string>();
  const sections = new Set<string>();
  const tabs = new Set<string>();
  const advancedTabs = new Set<string>();

  for (const entry of SETTINGS_SEARCH_ENTRIES) {
    assert.match(entry.id, /^[a-z0-9-]+$/);
    assert.ok(!ids.has(entry.id), `Duplicate setting ID ${entry.id}`);
    ids.add(entry.id);
    assert.equal(entry.titles.length, 2);
    assert.ok(entry.titles.every((title) => title.trim()), entry.titleKey);
    sections.add(entry.section);

    if (entry.section === 'studio') {
      tabs.add(entry.tab);
      if (entry.advanced) advancedTabs.add(entry.tab);
    } else {
      assert.equal(entry.tab, undefined, entry.id);
      assert.equal(entry.advanced, undefined, entry.id);
    }
    if (entry.fallbackId) {
      assert.ok(SETTINGS_SEARCH_ENTRIES.some((target) => target.id === entry.fallbackId && target.section === entry.section), entry.id);
    }
  }

  assert.ok(ids.size >= 40);
  assert.deepEqual([...sections].sort(), expectedSections);
  assert.deepEqual([...tabs].sort(), expectedTabs);
  assert.deepEqual([...advancedTabs].sort(), expectedTabs);

  const settingsRoot = path.resolve(process.cwd(), 'src/app/features/settings');
  const htmlFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.html')) htmlFiles.push(full);
    }
  };
  walk(settingsRoot);
  const combinedHtml = htmlFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const depsTs = fs.readFileSync(
    path.join(settingsRoot, 'components/settings-system-dependencies.component.ts'),
    'utf8'
  );
  const dynamicDepIds = new Set([...depsTs.matchAll(/id:\s*'([a-z0-9-]+)'/g)].map((m) => m[1]));

  for (const entry of SETTINGS_SEARCH_ENTRIES) {
    const hasStaticAnchor = combinedHtml.includes(`data-setting-id="${entry.id}"`);
    const hasDynamicDepAnchor = entry.section === 'system' && dynamicDepIds.has(entry.id);
    assert.ok(
      hasStaticAnchor || hasDynamicDepAnchor,
      `Missing data-setting-id anchor for setting "${entry.id}"`
    );
  }
});

test('OpenRouter STT catalogs enrich models and retain offline and cached choices', async (t) => {
  const setup = Object.create(SetupService.prototype) as SetupService;
  let online = false;
  const fetchCatalog = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!online) throw new Error('Network unavailable');

    if (url.endsWith('/audio/transcriptions/models')) {
      return Response.json({
        data: [
          { id: ' openai/whisper-1 ', name: ' OpenAI Whisper 1 ' },
          { id: 'openai/whisper-1', name: 'Duplicate' },
          { id: 'mistralai/voxtral', pricing: { prompt: 0, completion: '0' } },
          { id: 'vendor/model:free' },
          { id: 'vendor/unknown-price', pricing: { prompt: ' ', completion: null } },
          { id: ' ' }
        ]
      });
    }
    assert.ok(url.endsWith('/models?output_modalities=transcription'));
    return Response.json({
      data: [
        { id: 'openai/whisper-1', name: 'Alternate name', pricing: { prompt: '0.0001', completion: 0 } },
        { id: 'elevenlabs/scribe-v3', name: 'Scribe v3' }
      ]
    });
  });

  assert.deepEqual(await setup.getOpenRouterSttModels(), FALLBACK_OPENROUTER_STT_MODELS);

  online = true;
  const live = await setup.getOpenRouterSttModels(true);
  assert.deepEqual(live, [
    { id: 'openai/whisper-1', name: 'OpenAI Whisper 1', provider: 'openai', isFree: false, pricingLabel: '$0.0001' },
    { id: 'mistralai/voxtral', name: 'mistralai/voxtral', provider: 'mistralai', isFree: true },
    { id: 'vendor/model:free', name: 'vendor/model:free', provider: 'vendor', isFree: true },
    { id: 'vendor/unknown-price', name: 'vendor/unknown-price', provider: 'vendor', isFree: false },
    { id: 'elevenlabs/scribe-v3', name: 'Scribe v3', provider: 'elevenlabs', isFree: false }
  ]);

  online = false;
  assert.deepEqual(await setup.getOpenRouterSttModels(), live);
  assert.equal(fetchCatalog.mock.callCount(), 4);
  assert.deepEqual(await setup.getOpenRouterSttModels(true), live);
  assert.equal(fetchCatalog.mock.callCount(), 6);
});
