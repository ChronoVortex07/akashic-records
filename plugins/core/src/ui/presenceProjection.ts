import type { Awareness } from 'y-protocols/awareness';

import type { AkashicUiStateReader, RootView } from './uiState';

/** Shared privacy-preserving projection for explorer and note-header presence. */
export function awarenessNames(awareness: Awareness | null): readonly string[] {
  if (awareness === null) return [];
  const names = new Set<string>();
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID) continue;
    const name = (state.user as { name?: unknown } | null)?.name;
    if (typeof name === 'string' && name !== '') names.add(name);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

export function rootForPath(state: AkashicUiStateReader, path: string): RootView | null {
  const rootId = state.rootIdForPath(path);
  return state.roots.find((root) => root.rootId === rootId) ?? null;
}

export function roleRank(role: RootView['role']): number {
  return role === 'viewer' ? 0 : role === 'editor' ? 1 : 2;
}
