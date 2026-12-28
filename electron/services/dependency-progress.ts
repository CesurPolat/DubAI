import { StringDecoder } from 'node:string_decoder';

export type DependencyId = 'uvr' | 'faster-whisper' | 'clearvoice' | 'local-ser';
type Phase = 'preparing' | 'downloading' | 'installing' | 'verifying';
export interface DependencyProgress {
  id: DependencyId;
  kind: 'package' | 'model';
  phase: Phase | 'done' | 'failed';
  percent: number | null;
  detail: string;
  amount: string;
  revision: number;
  history: { phase: Phase; detail: string }[];
}

// Keep the latest package and model event per card for settings opened mid-download.
const latest = new Map<string, DependencyProgress>();
const listeners = new Set<(event: DependencyProgress) => void>();
let revision = 0;

export function dependencySnapshot(): DependencyProgress[] {
  return [...latest.values()];
}

export function subscribeDependencyProgress(listener: (event: DependencyProgress) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Never send raw process output, URLs, credentials or local paths to the renderer.
function label(value: string): string {
  const name = value.trim().split(/[?#]/)[0].split(/[\\/]/).pop() ?? '';
  return /^[a-z0-9][a-z0-9_.+\[\]-]{0,119}$/i.test(name) ? name : '';
}

function size(bytes: number): string {
  const unit = Math.min(3, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit];
}

export function beginDependencyProgress(id: DependencyId, kind: DependencyProgress['kind']) {
  const key = id + ':' + kind;
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let closed = false;
  let last: DependencyProgress | undefined;
  function emit(phase: DependencyProgress['phase'], detail = '', percent: number | null = null, amount = '') {
    if (closed || (last && last !== latest.get(key))) return;
    if (last && last.phase === phase && last.detail === detail && last.percent === percent && last.amount === amount) return;
    // Retain stage and file changes, never a line per byte counter.
    let history = last?.history ?? [];
    if (last && last.phase !== 'done' && last.phase !== 'failed' &&
        (last.phase !== phase || last.detail !== detail)) {
      history = [...history.slice(-7), { phase: last.phase, detail: last.detail }];
    }
    last = { id, kind, phase, detail, percent, amount, history, revision: ++revision };
    latest.set(key, last);
    for (const listener of listeners) listener(last);
  }
  function parse(raw: string) {
    const line = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
    if (!line) return;
    const bytes = /^Progress\s+(\d+)\s+of\s+(\d+)/i.exec(line);
    if (bytes) {
      const current = Number(bytes[1]), total = Number(bytes[2]);
      const percent = total ? Math.min(100, Math.floor(100 * current / total)) : null;
      emit('downloading', last?.detail, percent, size(current) + (total ? ' / ' + size(total) : ''));
      return;
    }
    const item = /^(Collecting|Downloading|Using cached|Processing)\s+(\S+)/i.exec(line);
    if (item) {
      const name = label(item[2].split(/[<>=!~;]/)[0]);
      emit(/^Downloading/i.test(line) ? 'downloading' : 'preparing', name || last?.detail);
      return;
    }
    if (/^(Installing collected packages|Attempting uninstall|Successfully installed)/i.test(line)) {
      emit('installing');
      return;
    }
    if (kind === 'model' && /^\d+(?:\.\d+)?[kmgt]?i?B$/i.test(line)) {
      emit('downloading', last?.detail, null, line);
      return;
    }
    // Ignore URL escapes, dependency versions and pip's installation step counts.
    if (/https?:\/\//i.test(line)) return;
    const pct = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line);
    const ratio = /(\d+(?:\.\d+)?)\s*([kmgt]?i?b?)\s*\/\s*(\d+(?:\.\d+)?)\s*([kmgt]?i?b?)\b/i.exec(line);
    if (pct || (ratio && /b$/i.test(ratio[4]))) {
      const part = ratio && ratio[2].toLowerCase() === ratio[4].toLowerCase() && Number(ratio[3]) > 0
        ? Number(ratio[1]) / Number(ratio[3]) * 100 : null;
      const value = pct ? Number(pct[1]) : part;
      const filename = /^([\w.+-]+):\s*\d/.exec(line)?.[1];
      emit('downloading', filename ? label(filename) : last?.detail,
        value === null ? null : Math.min(100, Math.floor(value)), ratio?.[0] ?? '');
      return;
    }
  }

  emit('preparing');
  return {
    stage(phase: Phase, detail = '') { emit(phase, label(detail)); },
    write(chunk: Buffer | string) {
      if (closed) return;
      const lines = (pending + (typeof chunk === 'string' ? chunk : decoder.write(chunk))).split(/[\r\n]/);
      pending = lines.pop()!.slice(-2048);
      for (const line of lines) parse(line);
    },
    finish(ok: boolean) {
      if (closed) return;
      parse(pending + decoder.end());
      emit(ok ? 'done' : 'failed', last?.detail, ok ? 100 : null);
      closed = true;
    }
  };
}
