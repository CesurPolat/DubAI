import assert from 'node:assert/strict';
import test from 'node:test';
import { beginDependencyProgress, dependencySnapshot, subscribeDependencyProgress } from '../services/dependency-progress';

test('DUB-64 keeps byte totals, file boundaries and a bounded, sanitized late-subscriber log', () => {
  const progress = beginDependencyProgress('uvr', 'package');
  const current = () => dependencySnapshot().find(e => e.id === 'uvr' && e.kind === 'package')!;
  for (let i = 0; i < 15; i++) progress.write('Collecting module-' + i + '\n');
  progress.write('Downloading https://user:password@private.test/a.whl?token=secret\rProgress 2048 of 0\n');
  assert.equal(current().percent, null);
  assert.equal(current().amount, '2.0 KiB');
  assert.equal(current().detail, 'a.whl');
  progress.write('Progress 4096 of 8192\n');
  assert.equal(current().percent, 50);
  assert.equal(current().history.length, 8);
  progress.write('Downloading b.whl (1.4 MB)\n');
  assert.equal(current().percent, null);
  assert.equal(current().detail, 'b.whl');
  assert.doesNotMatch(JSON.stringify(current()), /password|private|secret/);
  progress.finish(false);
  assert.equal(current().phase, 'failed');
  assert.equal(current().percent, null);
});

test('DUB-64 superseded model callbacks cannot overwrite a retry or another activity', () => {
  const old = beginDependencyProgress('local-ser', 'model');
  const next = beginDependencyProgress('local-ser', 'model');
  const phases: string[] = [];
  const stop = subscribeDependencyProgress(event => phases.push(event.phase));
  next.stage('downloading', 'emotion2vec');
  old.finish(false);
  next.write('45% 45MB/100MB\r');
  next.finish(true);
  stop();
  next.finish(false);
  assert.deepEqual(phases, ['downloading', 'downloading', 'done']);
  const event = dependencySnapshot().find(e => e.id === 'local-ser')!;
  assert.equal(event.percent, 100);
  assert.equal(event.phase, 'done');
});
