import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { formatUserFacingError, isAbortLikeError, stripElectronIpcPrefix } from '../../shared/error-format';
import { AudioMixService, readDubCheckpoint } from '../modules/dubbing/audio-mix.service';
import { DubbingContext } from '../modules/dubbing/dubbing-context';
import { SttService } from '../modules/dubbing/stt.service';
import { MangaColorizeService } from '../modules/manga/manga-colorize.service';
import { MangaIoService } from '../modules/manga/manga-io.service';
import type { MangaColorizeRequest } from '../modules/manga/manga.types';
import { MangaVlmService } from '../modules/manga/manga-vlm.service';
import { LnRagService } from '../modules/series-brain/ln-rag.service';
import { SeriesRegistry } from '../modules/series-brain/series-registry';
import { SeriesWikiService } from '../modules/series-brain/wiki.service';
import { ConfigService } from '../services/config.service';
import type { SeriesBrainService } from '../services/series-brain.service';

function fixture(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dubai-resilience-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'warn', () => {});
  return dir;
}

const cases: Array<[string, unknown, RegExp, string?]> = [
  ['401', new Error('OpenAI error (401): rejected'), /API anahtarı/, '401'],
  ['403', { status: 403 }, /erişim izin/, '403'],
  ['invalid key', { code: 'invalid_api_key' }, /API anahtarı/, 'invalid_api_key'],
  ['402', new Error('HTTP 402: insufficient credits'), /bakiye.*kredi/, '402'],
  ['budget', { code: 'in_flight_budget_exhausted' }, /bakiye/, '402'],
  ['429', new Error('STT_OPENROUTER_HTTP_429'), /hız sınırı.*bekleyip/, '429'],
  ['503', new Error('503 Service Unavailable'), /geçici.*sonra/, '503'],
  ['ENOENT', new Error('ENOENT: no such file or directory'), /Dosya bulunamadı.*yeniden seç/, 'ENOENT'],
  ['EACCES', { code: 'EACCES' }, /erişim izni/, 'EACCES'],
  ['ENOSPC', { code: 'ENOSPC' }, /boş alan/, 'ENOSPC'],
  ['ETIMEDOUT', new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }), /zaman aşım/, 'ETIMEDOUT'],
  ['FFmpeg ENOENT', "Error invoking remote method 'inspectMedia': Error: spawn ffprobe ENOENT", /FFmpeg.*Settings > System & Setup/, 'ENOENT'],
  ['invalid JSON', new SyntaxError('Unexpected token'), /Veri okunamadı/],
  ['serialized JSON error', "Error invoking remote method 'example': Error: SyntaxError: Unexpected token", /Veri okunamadı/]
];

for (const [label, error, pattern, code] of cases) {
  test(`DUB-05 formats ${label} with an action`, () => {
    const result = formatUserFacingError(error);
    assert.match(result.message, pattern);
    assert.equal(result.isAbort, false);
    assert.equal(result.code, code);
  });
}

test('DUB-05 identifies cancellation before and after IPC serialization', () => {
  for (const error of [
    new DOMException('Request interrupted', 'AbortError'),
    { code: 'ERR_CANCELED' },
    'The operation was aborted.',
    'STT_CANCELLED',
    "Error invoking remote method 'synthesizeDub': Error: İşlem iptal edildi."
  ]) {
    assert.equal(isAbortLikeError(error), true);
    assert.equal(formatUserFacingError(error).isAbort, true);
  }
  assert.equal(formatUserFacingError(new DOMException('Request expired', 'TimeoutError')).isAbort, false);
});

test('DUB-05 strips nested Electron prefixes and keeps a clear domain error', () => {
  const message = 'Önce çevrilmiş bir altyazı ekleyin.';
  const wrapped = `Error: Error invoking remote method 'dub': Error: Error invoking remote method 'mix': Error: ${message}`;
  assert.equal(stripElectronIpcPrefix(wrapped), message);
  assert.deepEqual(formatUserFacingError(wrapped), { message, isAbort: false });
  assert.equal(formatUserFacingError(null, 'Kaydedilemedi.').message, 'Kaydedilemedi.');
});

test('DUB-05 reconstructs the workspace from project files with a damaged index', (t) => {
  const dir = fixture(t);
  const context = new DubbingContext({} as never);
  t.mock.method(context, 'getVideosRoot', () => dir);
  const project = { id: 'project', name: 'Episode', mediaAssets: [], segments: [] };
  assert.equal(context.saveWorkspaceState(JSON.stringify({ projects: [project] })), true);
  for (const corrupt of ['{', 'null', '{"projectOrder":42,"projectFolders":{"project":true}}']) {
    fs.writeFileSync(path.join(dir, 'workspace.json'), corrupt);
    assert.deepEqual(JSON.parse(context.loadWorkspaceState()!), {
      activeProjectId: 'project', projects: [project]
    });
    assert.match(context.getProjectSubDir('project', 'dubs'), /episode__project/);
  }
});

test('DUB-05 bypasses corrupted dub cache files and keeps well-formed entries', (t) => {
  const dir = fixture(t);
  const checkpoint = path.join(dir, 'dub-checkpoint.json');
  const track = path.join(dir, 'dub_track_1_sample.mp3');
  const manifest = `${track}.mix-manifest.json`;
  const service = new AudioMixService({} as never, {} as never);
  fs.writeFileSync(checkpoint, '{\n');
  fs.writeFileSync(manifest, '{\n');
  assert.deepEqual(readDubCheckpoint(checkpoint), {});
  assert.deepEqual(service['readMixManifest'](dir, track), []);

  const clip = { inputFingerprint: 'fingerprint', filePath: track, rawDurationSec: 1 };
  fs.writeFileSync(checkpoint, JSON.stringify({ valid: clip, damaged: { ...clip, wordTimings: [null] } }));
  assert.deepEqual(readDubCheckpoint(checkpoint), { valid: clip });

  const group = { groupId: 'valid', segmentIds: ['1'], playStart: 0, playEnd: 1 };
  fs.writeFileSync(manifest, JSON.stringify([null, { ...group, sourceSegmentIds: '1' }, group]));
  assert.deepEqual(service['readMixManifest'](dir, track), [group]);
});

test('DUB-05 rejects missing dub input and STT media before starting work', async (t) => {
  const missing = path.join(fixture(t), 'deleted.mp4');
  const mix = new AudioMixService({ beginJob: () => assert.fail('started dub job') } as never, {} as never);
  await assert.rejects(mix.synthesizeDub({ projectId: 'test', sourceFilePath: missing, segments: [], duration: 0 }), /Kaynak medya.*yeniden ekleyin/);
  await assert.rejects(new SttService().transcribeMediaToSubtitles({ mediaPath: '', sourceLang: 'auto', engine: 'openrouter' }), /Kaynak medya.*yeniden ekleyin/);
});

function mangaRequest(sourcePath: string): MangaColorizeRequest {
  return {
    chapterId: 'test-chapter', pageId: 'test-page', sourcePath, provider: 'local',
    styleName: 'Default', stylePrompt: '', preserveSpeechBubbles: true, preserveLineArt: true
  };
}

test('DUB-05 can open manga after invalid workspace JSON without overwriting it', (t) => {
  const file = path.join(fixture(t), 'manga-workspace.json');
  const io = new MangaIoService();
  t.mock.method(io as unknown as { getStateFilePath(): string }, 'getStateFilePath', () => file);
  for (const corrupt of ['{', 'null', '{"chapters":{}}', '{"chapters":[null]}']) {
    fs.writeFileSync(file, corrupt);
    assert.equal(io.loadState(), null);
    assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
  }
  const good = '{"chapters":[]}';
  fs.writeFileSync(file, good);
  assert.equal(io.loadState(), good);
});

test('DUB-05 reports missing manga pages before colorization, export, or API access', async (t) => {
  const missing = path.join(fixture(t), 'missing.png');
  const io = new MangaIoService();
  const vlm = { prepareSeriesContext: () => assert.fail('started scene analysis') } as never;
  const service = new MangaColorizeService(io, vlm, () => {});
  await assert.rejects(service.colorizePage(mangaRequest(missing)), /manga sayfası.*yeniden içe aktarın/);
  await assert.rejects(io.exportPdf([{ sourcePath: missing, fileName: 'missing.png' }]), /missing\.png.*bulunamadı/);
});

test('DUB-05 reports a missing manga provider key before invoking scene analysis', async (t) => {
  const page = path.join(fixture(t), 'page.png');
  fs.writeFileSync(page, 'page');
  t.mock.method(ConfigService, 'get', () => '');
  const vlm = { prepareSeriesContext: () => assert.fail('started scene analysis') } as never;
  const service = new MangaColorizeService(new MangaIoService(), vlm, () => {});
  await assert.rejects(service.colorizePage({ ...mangaRequest(page), provider: 'openai' }), /API anahtarı.*Ayarlar/);
});

function stubMangaSeries(): SeriesBrainService {
  return {
    buildMangaSceneHints: () => ({ seriesName: 'Fixture', castList: '', locList: '' }),
    buildMangaColorizeContext: async () => null
  } as unknown as SeriesBrainService;
}

test('DUB-05 surfaces malformed scene JSON as a recoverable VLM warning', async (t) => {
  const page = path.join(fixture(t), 'page.png');
  fs.writeFileSync(page, 'page');
  t.mock.method(ConfigService, 'get', (key: string) => key === 'gptToken' ? 'test-key' : '');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: '{bad}' } }] }));
  const vlm = new MangaVlmService(() => {}, stubMangaSeries());
  const context = await vlm.prepareSeriesContext({ ...mangaRequest(page), seriesId: 'series' }, new AbortController().signal);
  assert.equal(context?.detectedScene, null);
  assert.match(context?.vlmError ?? '', /geçersiz bir yanıt.*tekrar deneyin/);
});

test('DUB-05 aborts in-flight manga scene analysis before entering generation', async (t) => {
  const page = path.join(fixture(t), 'page.png');
  fs.writeFileSync(page, 'page');
  t.mock.method(ConfigService, 'get', (key: string) => key === 'gptToken' ? 'test-key' : '');
  const started = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    started.resolve();
  }));
  const vlm = new MangaVlmService(() => {}, stubMangaSeries());
  const service = new MangaColorizeService(new MangaIoService(), vlm, () => {});
  const work = service.colorizePage({ ...mangaRequest(page), seriesId: 'series' });
  await started.promise;
  assert.equal(service.cancelColorize(), true);
  await assert.rejects(work, (error: unknown) => formatUserFacingError(error).isAbort);
  assert.equal(service.cancelColorize(), false);
});

function seriesFixture(t: TestContext) {
  const dir = fixture(t);
  const registry = new SeriesRegistry(() => {});
  t.mock.method(registry, 'getRootDir', () => dir);
  return { dir, registry, wiki: new SeriesWikiService(registry), rag: new LnRagService(registry) };
}

test('DUB-05 skips damaged series profiles and still lists the healthy series', (t) => {
  const { registry, wiki } = seriesFixture(t);
  const healthy = registry.createSeries('Healthy');
  const damaged = registry.createSeries('Damaged');
  for (const corrupt of ['{', 'null', '{"name":"Missing ID"}']) {
    fs.writeFileSync(path.join(registry.getSeriesDir(damaged.id), 'series.json'), corrupt);
    assert.equal(registry.getSeries(damaged.id), null);
    assert.deepEqual(registry.listSeries((series) => wiki.loadWikiGraph(series)).map((series) => series.id), [healthy.id]);
  }
});

test('DUB-05 skips syntactically and structurally malformed Wiki lines in both readers', (t) => {
  const { dir, registry, wiki } = seriesFixture(t);
  const series = registry.createSeries('With Wiki');
  const wikiPath = path.join(dir, 'wiki.jsonl');
  const character = (title: string) => JSON.stringify({ title, wikitext: '{{Infobox Character}}\n[[Category:Characters]]\n' + 'Wiki character details. '.repeat(5) });
  const episode = JSON.stringify({ title: 'Episode One', wikitext: '{{Infobox Anime Episode\n| season = 1\n| episode = 1\n}}' });
  fs.writeFileSync(wikiPath, [character('Before'), '{broken', 'null', '{"title":4,"wikitext":[]}', character('After'), episode].join('\n'));
  const updated = registry.saveSeries({ ...series, visualCatalog: { rootDir: '', manifestPath: '', wikiJsonlPath: wikiPath } });
  const graph = wiki.loadWikiGraph(updated);
  assert.ok(graph.has('before'));
  assert.ok(graph.has('after'));
  assert.deepEqual(wiki.listWikiEpisodes(series.id).map(({ key }) => key), ['S1E01']);
  fs.unlinkSync(wikiPath);
  assert.throws(() => wiki.searchWiki(series.id), /Wiki dosyası okunamadı.*yeniden bağlayın/);
});

test('DUB-05 falls back safely on damaged LN indexes and rejects writes to corrupted data', async (t) => {
  const { dir, registry, rag } = seriesFixture(t);
  const series = registry.createSeries('With documents');
  const index = path.join(registry.getSeriesDir(series.id), 'rag_index.json');
  for (const corrupt of ['{', 'null', '{"chunks":[null,{}]}']) {
    fs.writeFileSync(index, corrupt);
    assert.deepEqual(rag.loadRagChunks(series.id), []);
    assert.deepEqual(await rag.queryRag(series.id, 'Alice'), []);
    const document = path.join(dir, 'novel.txt');
    fs.writeFileSync(document, 'Alice explored the ancient city in search of a long-lost relic.');
    await assert.rejects(rag.importDocument(series.id, undefined, document), /LN indeksi okunamadı.*yedekten/);
    assert.equal(fs.readFileSync(index, 'utf8'), corrupt);
  }
});

test('DUB-05 rejects empty LN imports and gives a setup action for missing embedding keys', async (t) => {
  const { dir, registry, rag } = seriesFixture(t);
  const series = registry.createSeries('Documents');
  const document = path.join(dir, 'novel.txt');
  fs.writeFileSync(document, '   ');
  await assert.rejects(rag.importDocument(series.id, undefined, document), /metin çıkarılamadı/);
  assert.deepEqual(registry.getSeries(series.id)?.documents, []);
  fs.writeFileSync(document, 'Alice explored the ancient city in search of a long-lost relic.');
  await rag.importDocument(series.id, undefined, document);
  t.mock.method(ConfigService, 'get', () => '');
  await assert.rejects(rag.embedSeriesIndex(series.id), /Ayarlar.*API anahtarı/);
  assert.equal((await rag.queryRag(series.id, 'Alice'))[0]?.mode, 'bm25');
});

test('DUB-05 keyword search survives malformed rows alongside valid LN chunks', async (t) => {
  const { registry, rag } = seriesFixture(t);
  const series = registry.createSeries('Mixed index');
  const valid = { id: '1', docId: 'doc', docTitle: 'Title', chunkIndex: 0, text: 'Alice found the map.' };
  fs.writeFileSync(path.join(registry.getSeriesDir(series.id), 'rag_index.json'), JSON.stringify({
    chunks: [null, { ...valid, text: 12 }, valid]
  }));
  assert.deepEqual((await rag.queryRag(series.id, 'Alice')).map((hit) => hit.chunkId), ['1']);
});
