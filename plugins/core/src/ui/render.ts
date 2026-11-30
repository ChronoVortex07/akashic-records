import type { ConnectionSnapshot } from '../client/connection';
import { describeSnapshot } from './format';

/** Render status rows with textContent only: service-provided text is never parsed as HTML. */
export function renderSnapshot(container: HTMLElement, snapshot: ConnectionSnapshot, now: number): void {
  container.empty();
  const list = container.createDiv({ cls: 'ls-core-status' });
  list.dataset.state = snapshot.kind;
  for (const row of describeSnapshot(snapshot, now)) {
    const line = list.createDiv({ cls: 'ls-core-status-row' });
    line.createSpan({ cls: 'ls-core-status-label', text: row.label });
    line.createSpan({ cls: 'ls-core-status-value', text: row.value });
  }
}
