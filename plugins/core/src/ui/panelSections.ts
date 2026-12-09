export type PanelSectionId = 'transfers' | 'invitations' | 'people';

export const PANEL_SECTION_ORDER: readonly PanelSectionId[] = [
  'transfers',
  'invitations',
  'people',
];

export const PANEL_SECTIONS_KEY = 'akashic-records-panel-collapsed';

export function parseCollapsed(raw: unknown): Set<PanelSectionId> {
  if (!Array.isArray(raw) || !raw.every(isPanelSectionId)) return new Set();
  return new Set(raw);
}

export function splitSections(collapsed: ReadonlySet<PanelSectionId>): {
  open: PanelSectionId[];
  collapsed: PanelSectionId[];
} {
  const open: PanelSectionId[] = [];
  const docked: PanelSectionId[] = [];
  for (const section of PANEL_SECTION_ORDER) {
    if (collapsed.has(section)) docked.push(section);
    else open.push(section);
  }
  return { open, collapsed: docked };
}

export const PANEL_WEIGHTS_KEY = 'akashic-records-panel-weights';

/** The least body height an open pane keeps while its handle is dragged (about two rows). */
export const MIN_PANE_BODY_PX = 56;

export type SectionWeights = ReadonlyMap<PanelSectionId, number>;

export interface PaneMeasure {
  weight: number;
  height: number;
  min: number;
}

/** Strict: anything other than known ids with finite positive weights means equal heights. */
export function parseWeights(raw: unknown): Map<PanelSectionId, number> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return new Map();
  const parsed = new Map<PanelSectionId, number>();
  for (const [id, weight] of Object.entries(raw)) {
    if (!isPanelSectionId(id) || typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
      return new Map();
    }
    parsed.set(id, weight);
  }
  return parsed;
}

/** Weights of the open panes only (missing → 1), scaled to a mean of 1 so they always fill the space. */
export function normalizeWeights(
  weights: SectionWeights,
  open: ReadonlySet<PanelSectionId>,
): Map<PanelSectionId, number> {
  const ids = PANEL_SECTION_ORDER.filter((id) => open.has(id));
  if (ids.length === 0) return new Map();
  const raw = ids.map((id) => weights.get(id) ?? 1);
  const mean = raw.reduce((sum, weight) => sum + weight, 0) / ids.length;
  return new Map(ids.map((id, index) => [id, raw[index]! / mean]));
}

export function weightsToStorage(weights: SectionWeights): Record<string, number> {
  return Object.fromEntries(weights);
}

/** Moves `delta` px from `below` to `above`, keeping the pair's total weight and height. */
export function resizePair(
  above: PaneMeasure,
  below: PaneMeasure,
  delta: number,
): { above: number; below: number } {
  const height = above.height + below.height;
  const weight = above.weight + below.weight;
  if (height < above.min + below.min || height <= 0) {
    return { above: above.weight, below: below.weight };
  }
  const aboveHeight = Math.min(Math.max(above.height + delta, above.min), height - below.min);
  const aboveWeight = weight * aboveHeight / height;
  return { above: aboveWeight, below: weight - aboveWeight };
}

/** The nearest open pane before `section`; null when `section` is collapsed or nothing above it is open. */
export function handlePartner(
  open: ReadonlySet<PanelSectionId>,
  section: PanelSectionId,
): PanelSectionId | null {
  if (!open.has(section)) return null;
  const before = PANEL_SECTION_ORDER.slice(0, PANEL_SECTION_ORDER.indexOf(section));
  return before.filter((id) => open.has(id)).at(-1) ?? null;
}

function isPanelSectionId(value: unknown): value is PanelSectionId {
  return typeof value === 'string'
    && (PANEL_SECTION_ORDER as readonly string[]).includes(value);
}
