import type { ConnectionSnapshot } from '../client/connection';
import { describeSnapshot, type Row } from './format';

/** Render status rows with textContent only: service-provided text is never parsed as HTML. */
export function renderSnapshot(container: HTMLElement, snapshot: ConnectionSnapshot, now: number): void {
  renderRows(container, describeSnapshot(snapshot, now), snapshot.kind);
}

export function renderRows(container: HTMLElement, rows: Row[], state: string): void {
  container.empty();
  const list = container.createDiv({ cls: 'ls-core-status' });
  list.dataset.state = state;
  for (const row of rows) {
    const line = list.createDiv({ cls: 'ls-core-status-row' });
    line.createSpan({ cls: 'ls-core-status-label', text: row.label });
    line.createSpan({ cls: 'ls-core-status-value', text: row.value });
  }
}
