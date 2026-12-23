import assert from 'node:assert/strict';
import { test } from 'node:test';
import en from '../../src/app/core/i18n/en.json';
import tr from '../../src/app/core/i18n/tr.json';

function flatten(catalog: Record<string, unknown>, prefix = ''): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(catalog)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      assert.ok(value.trim(), `Empty translation for ${path}`);
      entries.set(path, value);
      continue;
    }
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), `Invalid entry at ${path}`);
    const nested = flatten(value as Record<string, unknown>, path);
    assert.ok(nested.size, `Empty group at ${path}`);
    for (const [nestedKey, translation] of nested) entries.set(nestedKey, translation);
  }
  return entries;
}

function placeholders(translation: string): string[] {
  return [...translation.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((match) => match[1]).sort();
}

test('TR and EN catalogs have identical non-empty keys and interpolation placeholders', () => {
  const turkish = flatten(tr);
  const english = flatten(en);
  assert.ok(turkish.size > 0);
  assert.deepEqual([...turkish.keys()].sort(), [...english.keys()].sort());
  for (const [key, translation] of turkish) {
    assert.deepEqual(placeholders(translation), placeholders(english.get(key)!), key);
  }
});
