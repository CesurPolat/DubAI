import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampPanelSize,
  fitPanelLayout,
  getPanelBounds,
  parseStoredPanelLayout,
  serializePanelLayout,
} from '../../src/app/core/services/panel-layout.utils';
import type { PanelId } from '../../src/app/core/services/panel-layout.utils';

const defaults = {
  dubbingInspectorWidth: 420,
  dubbingTimelineHeight: 176,
  mangaSidebarWidth: 256,
  mangaInspectorWidth: 352,
};

test('panel layout starts with the studio defaults', () => {
  assert.deepEqual(parseStoredPanelLayout(null), defaults);
});

test('each studio panel enforces its configured minimum and maximum', () => {
  const limits: Record<PanelId, [number, number]> = {
    dubbingInspectorWidth: [280, 680],
    dubbingTimelineHeight: [120, 420],
    mangaSidebarWidth: [180, 420],
    mangaInspectorWidth: [260, 560],
  };
  for (const panel of Object.keys(limits) as PanelId[]) {
    assert.equal(clampPanelSize(panel, 0), limits[panel][0], panel);
    assert.equal(clampPanelSize(panel, 1000), limits[panel][1], panel);
  }
});

test('dubbing panel bounds leave room for the preview and upper workspace', () => {
  const viewport = { width: 800, height: 600 };
  assert.equal(clampPanelSize('dubbingInspectorWidth', 680, viewport), 440);
  assert.equal(clampPanelSize('dubbingTimelineHeight', 420, viewport), 340);
});

test('manga layout fits both panels while reserving 320 pixels for the canvas', () => {
  const viewport = { width: 800, height: 600 };
  const layout = fitPanelLayout(defaults, viewport);

  assert.equal(layout.mangaSidebarWidth, 220);
  assert.equal(layout.mangaInspectorWidth, 260);
  assert.equal(clampPanelSize('mangaSidebarWidth', 420, viewport, 300), 180);
  assert.equal(clampPanelSize('mangaInspectorWidth', 560, viewport, 180), 300);
});

test('the center keeps its space when the viewport cannot fit the nominal panel minimums', () => {
  const viewport = { width: 640, height: 320 };
  const layout = fitPanelLayout(defaults, viewport);

  assert.equal(layout.mangaSidebarWidth + layout.mangaInspectorWidth, viewport.width - 320);
  assert.deepEqual(
    getPanelBounds('mangaSidebarWidth', viewport, layout.mangaInspectorWidth),
    { min: layout.mangaSidebarWidth, max: layout.mangaSidebarWidth },
  );
  assert.equal(layout.dubbingTimelineHeight, 60);
});

test('stored layouts accept valid sizes and fill absent fields with defaults', () => {
  assert.deepEqual(parseStoredPanelLayout('{"mangaInspectorWidth":400}'), {
    ...defaults,
    mangaInspectorWidth: 400,
  });
});

test('invalid stored data falls back to defaults or clamps numeric values', () => {
  for (const raw of ['{invalid}', 'null', '[]', '42', '{"mangaSidebarWidth":NaN}']) {
    assert.deepEqual(parseStoredPanelLayout(raw), defaults);
  }

  assert.deepEqual(
    parseStoredPanelLayout(
      '{"dubbingInspectorWidth":-50,"dubbingTimelineHeight":10000,"mangaSidebarWidth":"NaN","mangaInspectorWidth":1e999}',
    ),
    { ...defaults, dubbingInspectorWidth: 280, dubbingTimelineHeight: 420 },
  );
  assert.equal(clampPanelSize('mangaSidebarWidth', NaN), defaults.mangaSidebarWidth);
});

test('panel layout serialization round-trips custom values', () => {
  const state = {
    dubbingInspectorWidth: 500,
    dubbingTimelineHeight: 200,
    mangaSidebarWidth: 250,
    mangaInspectorWidth: 400,
  };
  assert.deepEqual(parseStoredPanelLayout(serializePanelLayout(state)), state);
});