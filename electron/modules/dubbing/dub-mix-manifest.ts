import { readFileSync } from 'node:fs';
import type { DubMixGroup } from './audio-mix.service';

export function isSegmentIdArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === 'string');
}

export function readDubMixManifest(trackPath: string): DubMixGroup[] {
  try {
    const groups = JSON.parse(readFileSync(`${trackPath}.mix-manifest.json`, 'utf8'));
    if (!Array.isArray(groups)) return [];
    return groups.filter((group): group is DubMixGroup =>
      group && typeof group.groupId === 'string' && isSegmentIdArray(group.segmentIds) &&
      group.segmentIds.length > 0 &&
      (group.sourceSegmentIds === undefined || isSegmentIdArray(group.sourceSegmentIds)) &&
      (group.lastGoodClip?.segmentIds === undefined || isSegmentIdArray(group.lastGoodClip.segmentIds)) &&
      Number.isFinite(group.playStart) && group.playStart >= 0 &&
      Number.isFinite(group.playEnd) && group.playEnd > group.playStart
    );
  } catch {
    return [];
  }
}
