import type { Readable } from 'node:stream';
import { beginDependencyProgress, type DependencyId } from '../../services/dependency-progress';

// Model loaders share stderr with warnings, inference progress and potentially private paths.
// Start only on byte counters, never ordinary file counts or inference iterations.
export function watchModelDownload(
  stream: Readable, id: DependencyId, model: string
): (ok: boolean) => void {
  let reporter: ReturnType<typeof beginDependencyProgress> | undefined;
  let tail = '';
  let done = false;
  let hasTotal = false;

  function inspect(raw: string) {
    const line = raw.replace(/\x1b\[[0-9;]*[a-z]/gi, '').trim();
    if ((id === 'clearvoice' && line === 'DUBAI_MOSS_READY') ||
        (id === 'uvr' && /Load model duration:|Processing with model:/i.test(line))) {
      tail = ''; // A trailing partial line in this chunk already belongs to inference.
      finish(true);
      return;
    }
    const percent = line.match(/(\d{1,3})%\s*\|/);
    // Standard tqdm puts the unit only on the rate. HF Xet puts B on both counters.
    const sizes = line.slice(line.lastIndexOf('|') + 1)
      .match(/(\d+(?:\.\d+)?[kMGT]?i?B?)\s*\/\s*(\d+(?:\.\d+)?[kMGT]?i?B?)\b/i);
    const byteRate = /i?B\/s\b/i.test(line);
    const knownTotal = percent && sizes && (byteRate || /B$/i.test(sizes[2]));
    const unknownTotal = !hasTotal && (byteRate || line.startsWith('Downloading bytes:'))
      ? line.match(/\b([1-9]\d*(?:\.\d+)?[kMGT]?i?B)(?=\s*(?:\[|,|$))/i)?.[1] : undefined;
    if (!knownTotal && !unknownTotal) return;
    if (!reporter) {
      reporter = beginDependencyProgress(id, 'model');
      reporter.stage('downloading', model);
    }
    // Never forward unfiltered Python output to the renderer.
    if (knownTotal) {
      hasTotal = true;
      reporter.write(percent[1] + '% ' + sizes[1] + '/' + sizes[2] + '\n');
    } else if (unknownTotal) reporter.write(unknownTotal + '\n');
  }

  function onData(chunk: Buffer | string) {
    const lines = (tail + chunk.toString()).split(/[\r\n]/);
    tail = lines.pop()!.slice(-2048);
    for (const line of lines) {
      if (done) break;
      inspect(line);
    }
    // tqdm prefixes each redraw with CR and may pause indefinitely before ending the line.
    if (!done && (tail.includes('B/s') || /B\s*\/\s*[\d.]+[kMGT]?B/.test(tail))) inspect(tail);
  }

  function finish(ok: boolean) {
    if (done) return;
    done = true;
    stream.off('data', onData);
    if (tail) inspect(tail);
    reporter?.finish(ok);
  }

  stream.on('data', onData);
  return finish;
}
