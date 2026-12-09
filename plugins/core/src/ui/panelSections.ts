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

function isPanelSectionId(value: unknown): value is PanelSectionId {
  return typeof value === 'string'
    && (PANEL_SECTION_ORDER as readonly string[]).includes(value);
}
