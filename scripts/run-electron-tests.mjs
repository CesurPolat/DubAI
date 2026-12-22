import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourceDir = join(root, 'electron', '__tests__');
const outdir = join(root, 'dist', 'electron-tests');
const tests = (await readdir(sourceDir, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
  .map((entry) => entry.name)
  .sort();

if (tests.length === 0) {
  throw new Error('No Electron unit tests found.');
}

await build({
  entryPoints: tests.map((test) => join(sourceDir, test)),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  outdir,
  outExtension: { '.js': '.cjs' },
  sourcemap: 'inline'
});

const bundles = tests.map((test) => join(outdir, test.replace(/\.ts$/, '.cjs')));
const stub = join(root, 'scripts', 'electron-test-stub.cjs');
const result = spawnSync(process.execPath, ['--require', stub, '--enable-source-maps', '--test', ...bundles], {
  cwd: root,
  stdio: 'inherit'
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
