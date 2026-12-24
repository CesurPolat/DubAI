export const PANEL_LIMITS = {
  dubbingInspectorWidth: { default: 420, min: 280, max: 680 },
  dubbingTimelineHeight: { default: 176, min: 120, max: 420 },
  mangaSidebarWidth: { default: 256, min: 180, max: 420 },
  mangaInspectorWidth: { default: 352, min: 260, max: 560 },
} as const;

export type PanelId = keyof typeof PANEL_LIMITS;
export type PanelLayoutState = Record<PanelId, number>;
export type PanelViewport = { width: number; height: number };

type MangaPanel = 'mangaSidebarWidth' | 'mangaInspectorWidth';

export const MANGA_SIBLING: Record<MangaPanel, MangaPanel> = {
  mangaSidebarWidth: 'mangaInspectorWidth',
  mangaInspectorWidth: 'mangaSidebarWidth',
};

const panelIds = Object.keys(PANEL_LIMITS) as PanelId[];

function mangaMinimum(panel: MangaPanel, budget: number): number {
  const sidebarMin = PANEL_LIMITS.mangaSidebarWidth.min;
  const inspectorMin = PANEL_LIMITS.mangaInspectorWidth.min;
  const totalMin = sidebarMin + inspectorMin;
  if (budget >= totalMin) return PANEL_LIMITS[panel].min;

  // Below the combined minimum, share the remaining width to keep the canvas visible.
  const sidebarWidth = Math.round(budget * sidebarMin / totalMin);
  return panel === 'mangaSidebarWidth' ? sidebarWidth : budget - sidebarWidth;
}

export function getPanelBounds(panel: PanelId, viewport?: PanelViewport, siblingWidth?: number) {
  const limits = PANEL_LIMITS[panel];
  if (!viewport) return { min: limits.min, max: limits.max };

  let available: number;
  let minimum: number = limits.min;
  switch (panel) {
    case 'dubbingInspectorWidth':
      available = viewport.width - 360;
      break;
    case 'dubbingTimelineHeight':
      available = viewport.height - 260;
      break;
    default: {
      const budget = Math.max(0, Math.floor(viewport.width - 320));
      const siblingMin = mangaMinimum(MANGA_SIBLING[panel], budget);
      minimum = mangaMinimum(panel, budget);
      available = budget - Math.max(siblingMin, siblingWidth ?? siblingMin);
      break;
    }
  }

  const max = Math.max(0, Math.min(limits.max, Math.floor(available)));
  return { min: Math.min(minimum, max), max };
}

export function clampPanelSize(
  panel: PanelId,
  value: number,
  viewport?: PanelViewport,
  siblingWidth?: number,
): number {
  const { min, max } = getPanelBounds(panel, viewport, siblingWidth);
  const size = Number.isFinite(value) ? Math.round(value) : PANEL_LIMITS[panel].default;
  return Math.max(min, Math.min(max, size));
}

export function fitPanelLayout(state: PanelLayoutState, viewport: PanelViewport): PanelLayoutState {
  const { mangaSidebarWidth, mangaInspectorWidth } = state;
  const sidebarWidth = clampPanelSize('mangaSidebarWidth', mangaSidebarWidth, viewport);
  return {
    dubbingInspectorWidth: clampPanelSize('dubbingInspectorWidth', state.dubbingInspectorWidth, viewport),
    dubbingTimelineHeight: clampPanelSize('dubbingTimelineHeight', state.dubbingTimelineHeight, viewport),
    mangaSidebarWidth: sidebarWidth,
    mangaInspectorWidth: clampPanelSize('mangaInspectorWidth', mangaInspectorWidth, viewport, sidebarWidth),
  };
}

export function parseStoredPanelLayout(raw: string | null): PanelLayoutState {
  let stored: unknown;
  try {
    stored = raw === null ? null : JSON.parse(raw);
  } catch {
    stored = null;
  }

  const entries = stored as Partial<Record<PanelId, unknown>> | null;
  return Object.fromEntries(panelIds.map((panel) => {
    const value = entries?.[panel];
    return [panel, clampPanelSize(panel, typeof value === 'number' ? value : NaN)];
  })) as PanelLayoutState;
}

export function serializePanelLayout(state: PanelLayoutState): string {
  return JSON.stringify(state);
}