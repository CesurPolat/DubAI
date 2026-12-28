import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { watchModelDownload } from '../modules/dubbing/model-download';
import { subscribeDependencyProgress, type DependencyId, type DependencyProgress } from '../services/dependency-progress';

function fixture(t: TestContext, id: DependencyId) {
  const events: DependencyProgress[] = [];
  const unsubscribe = subscribeDependencyProgress(e => events.push(e));
  t.after(() => { unsubscribe(); });
  const stream = new PassThrough();
  const finish = watchModelDownload(stream, id, 'weights.bin');
  return { events, stream, finish };
}

test('DUB-64 UVR reports tqdm bytes from split stderr and stops before separation', t => {
  const { events, stream, finish } = fixture(t, 'uvr');
  stream.write('\r 42%|####1     | 32.0M/76.');
  stream.write('9M [00:00<00:00, 3.95TiB/s]');
  assert.equal(events.at(-1)?.percent, 42);
  assert.equal(events.at(-1)?.amount, '32.0M/76.9M');
  stream.write('\nINFO Load model duration: 00:02:00\n');
  stream.write('\r 33%|### | 1/3 [00:02<00:04, 2.00it/s]\n');
  finish(false);
  assert.equal(events.at(-1)?.phase, 'done');
  assert.equal(stream.listenerCount('data'), 0);
});

test('DUB-64 cached models, inference and file counts never activate a transfer', t => {
  const { events, stream, finish } = fixture(t, 'clearvoice');
  stream.write('Fetching 5 files: 100%|#####| 5/5 [00:00, 233it/s]\rDUBAI_MOSS_READY\n50%|##| 1MB/2MB');
  stream.write('100%|#####| 25MB/25MB [00:05, 5MB/s]\r');
  finish(true);
  assert.equal(events.length, 0);
});

test('DUB-64 shows Xet bytes without inventing a percentage or resetting a known total', t => {
  const { events, stream, finish } = fixture(t, 'clearvoice');
  stream.write('Downloading bytes: | 4.2MB, 1MB/s\r');
  assert.equal(events.at(-1)?.amount, '4.2MB');
  assert.equal(events.at(-1)?.percent, null);
  stream.write('Reconstructing: 25%|##| 32.0MB / 128MB\rDownloading bytes: | 12MB, 1MB/s\r');
  assert.equal(events.at(-1)?.percent, 25);
  finish(true);
});

test('DUB-64 Hugging Face byte progress stays private and fails cleanly on abort', t => {
  const { events, stream, finish } = fixture(t, 'faster-whisper');
  stream.write('Authorization: secret\n\rReconstructing: 25%|##| 32.0MB / 128MB');
  assert.equal(events.at(-1)?.percent, 25);
  finish(false);
  assert.equal(events.at(-1)?.phase, 'failed');
  assert.ok(events.every(e => e.kind === 'model' && e.id === 'faster-whisper'));
  assert.doesNotMatch(JSON.stringify(events), /secret|Reconstructing/);
});

test('DUB-64 ModelScope reports only byte counters, then releases stderr after model initialization', t => {
  const { events, stream, finish } = fixture(t, 'local-ser');
  stream.write('\rDownloading [/private/path]: 50%|#####| 23M/46M [00:02, 11MB/s]\r');
  assert.equal(events.at(-1)?.percent, 50);
  assert.equal(events.at(-1)?.detail, 'weights.bin');
  finish(true);
  assert.equal(events.at(-1)?.percent, 100);
  assert.equal(stream.listenerCount('data'), 0);
});
