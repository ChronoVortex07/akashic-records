import type { ConnectionSnapshot, ConnectionStateKind } from '../client/connection';
import type { ShareRole, VaultRole } from '../sync/contract';

export const STATE_LABELS: Record<ConnectionStateKind, string> = {
  not_configured: 'Not configured',
  idle: 'Not checked',
  checking: 'Checking…',
  connected: 'Connected',
  offline: 'Offline',
  auth_failed: 'Authentication failed',
  incompatible: 'Incompatible version',
  request_failed: 'Request failed',
};

export function formatAgo(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1_024 && unit < units.length - 1) {
    value /= 1_024;
    unit++;
  }
  const rounded = value >= 10 || unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unit]}`;
}

export function roleLabel(role: VaultRole): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

export function withArticle(role: ShareRole): string {
  return `${role === 'editor' ? 'an' : 'a'} ${role}`;
}

export function ownersFirst<T extends { readonly role: VaultRole }>(people: readonly T[]): T[] {
  const owners: T[] = [];
  const others: T[] = [];
  for (const person of people) {
    (person.role === 'owner' ? owners : others).push(person);
  }
  return [...owners, ...others];
}

export interface Row {
  label: string;
  value: string;
}

/** Rows for the status view. Pure, so it is unit-tested; rendering uses textContent only. */
export function describeSnapshot(s: ConnectionSnapshot, now: number): Row[] {
  const rows: Row[] = [
    { label: 'Service URL', value: s.baseUrl ?? '—' },
    { label: 'State', value: STATE_LABELS[s.kind] },
    { label: 'Details', value: s.message },
  ];
  if (s.hint) rows.push({ label: 'What to do', value: s.hint });
  const last = s.lastSuccess;
  if (last) {
    rows.push(
      { label: 'Service', value: `${last.service.instance} (knowledge-api ${last.service.version})` },
      { label: 'API version', value: last.apiVersion },
      { label: 'Account', value: last.account },
      { label: 'Last success', value: `${new Date(last.at).toLocaleString()} (${formatAgo(last.at, now)})` },
      { label: 'Round-trip latency', value: `${last.latencyMs} ms` },
    );
  } else {
    rows.push({ label: 'Last success', value: 'None this session' });
  }
  if (s.requestId) rows.push({ label: 'Request id', value: s.requestId });
  return rows;
}

export function noticeText(s: ConnectionSnapshot): string {
  if (s.kind === 'connected' && s.lastSuccess) return `Knowledge service: connected (${s.lastSuccess.latencyMs} ms)`;
  return `Knowledge service: ${STATE_LABELS[s.kind]} — ${s.message}`;
}
