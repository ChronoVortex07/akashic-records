import { Platform, type Plugin } from 'obsidian';

import type { AkashicUiStateReader, OverallState } from './uiState';

/** Desktop-only aggregate sync status. */
export class StatusBar {
  private readonly item: HTMLElement | null;
  private readonly unsubscribe: (() => void) | null;

  constructor(
    plugin: Pick<Plugin, 'addStatusBarItem'>,
    private readonly state: AkashicUiStateReader,
    openPanel: () => void,
  ) {
    if (Platform.isMobile) {
      this.item = null;
      this.unsubscribe = null;
      return;
    }
    this.item = plugin.addStatusBarItem();
    this.item.addClass('akashic-status-bar');
    this.item.addEventListener('click', openPanel);
    this.unsubscribe = state.subscribe(() => this.render());
    this.render();
  }

  dispose(): void {
    this.unsubscribe?.();
    this.item?.remove();
  }

  private render(): void {
    if (this.item === null) return;
    const { state, done, total } = this.state.overall;
    const progress = total <= 0 ? '' : ` · ${Math.round(Math.max(0, Math.min(1, done / total)) * 100)}%`;
    this.item.setText(`${stateLabel(state)}${progress}`);
  }
}

function stateLabel(state: OverallState): string {
  const labels: Record<OverallState, string> = {
    'signed-out': 'Not signed in',
    off: 'Not syncing',
    starting: 'Starting',
    syncing: 'Syncing',
    paused: 'Paused',
    synced: 'Synced',
    offline: 'Offline',
    error: 'Needs attention',
  };
  return labels[state];
}
