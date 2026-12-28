import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { subscribeDependencyProgress, type DependencyProgress } from '../services/dependency-progress';
import { SetupService } from '../services/setup.service';

function fixture(t: TestContext) {
  const setup = Object.create(SetupService.prototype) as SetupService;
  Object.assign(setup, {
    resolvePythonRunner: async () => 'mock-python',
    probePythonImport: async () => ({ ok: true, message: '' }),
    checkUvrCudaReady: async () => false
  });
  const events: DependencyProgress[] = [];
  const unsubscribe = subscribeDependencyProgress(event => events.push(event));
  t.after(() => { unsubscribe(); });
  const children: Array<EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; args: string[] }> = [];
  t.mock.method(childProcess, 'spawn', (runner: string, args: string[]) => {
    assert.equal(runner, 'mock-python');
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), args });
    children.push(child);
    return child;
  });
  const nextChild = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    const child = children.shift();
    assert.ok(child);
    return child;
  };
  return { setup, events, nextChild };
}

test('DUB-64 streams pip bytes before exit, preserves the lock and verifies imports before success', async t => {
  const { setup, events, nextChild } = fixture(t);
  const result = setup.installLocalSer();
  const child = await nextChild();
  assert.deepEqual(child.args.slice(-4), ['funasr', 'modelscope', '--progress-bar', 'raw']);
  assert.equal((await setup.installClearVoice()).ok, false);
  child.stdout.emit('data', Buffer.from('Downloading funasr.whl\nProgress 12'));
  child.stdout.emit('data', Buffer.from('8 of 512\n'));
  assert.equal(events.at(-1)?.percent, 25);
  assert.equal(events.at(-1)?.detail, 'funasr.whl');
  child.emit('close', 0);
  assert.equal((await result).ok, true);
  assert.ok(events.every(e => e.id === 'local-ser' && e.kind === 'package'));
  assert.deepEqual(events.slice(-2).map(e => e.phase), ['verifying', 'done']);
});

test('DUB-64 retries only unsupported pip output modes and releases the lock after failures', async t => {
  const { setup, events, nextChild } = fixture(t);
  const whisper = setup.installFasterWhisper();
  const raw = await nextChild();
  raw.stderr.emit('data', Buffer.from("option --progress-bar: invalid choice: 'raw'\n"));
  raw.emit('close', 2);
  const fallback = await nextChild();
  assert.deepEqual(fallback.args.slice(-2), ['--progress-bar', 'on']);
  fallback.stderr.emit('data', Buffer.from('Network offline\n'));
  fallback.emit('close', 1);
  assert.deepEqual(await whisper, { ok: false, message: 'Network offline' });
  assert.equal(events.at(-1)?.phase, 'failed');
  const clear = setup.installClearVoice();
  (await nextChild()).emit('error', new Error('mock spawn error'));
  assert.equal((await clear).ok, false);
  assert.equal(events.at(-1)?.id, 'clearvoice');
  assert.equal(events.at(-1)?.phase, 'failed');
});

test('DUB-64 reports UVR CPU and CUDA retry stages without declaring success on failed CUDA verification', async t => {
  const { setup, events, nextChild } = fixture(t);
  const cpu = setup.installUvrCli(false);
  const first = await nextChild();
  assert.ok(first.args.includes('audio-separator[cpu]'));
  first.emit('close', 0);
  assert.equal((await cpu).ok, true);
  events.length = 0;
  const gpu = setup.installUvrCli(true);
  const uninstall = await nextChild();
  assert.ok(uninstall.args.includes('uninstall') && !uninstall.args.includes('--progress-bar'));
  uninstall.emit('close', 0);
  (await nextChild()).emit('close', 1);
  (await nextChild()).emit('close', 0);
  const packages = await nextChild();
  assert.ok(packages.args.includes('audio-separator[gpu]'));
  packages.emit('close', 0);
  assert.equal((await gpu).ok, false);
  assert.ok(events.every(e => e.id === 'uvr'));
  assert.deepEqual(events.filter(e => e.detail.startsWith('torch+')).map(e => e.detail), ['torch+cu126', 'torch+cu128']);
  assert.deepEqual(events.slice(-2).map(e => e.phase), ['verifying', 'failed']);
});
