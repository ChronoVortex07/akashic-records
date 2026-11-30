import type { ConnectionSnapshot, ConnectionStateKind } from '../client/connection';
import type { InstalledBuild, UpdateSnapshot, UpdateStateKind } from '../update/updater';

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
      { label: 'Device token', value: last.tokenName },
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

export const UPDATE_LABELS: Record<UpdateStateKind, string> = {
  idle: 'Not checked',
  checking: 'Checking…',
  up_to_date: 'Up to date',
  available: 'Update available',
  installing: 'Installing…',
  installed: 'Installed',
  unavailable: 'Unavailable',
  failed: 'Failed',
};

export function buildLabel(installed: InstalledBuild | null): string {
  return installed ? `${installed.release_id} (${installed.commit.slice(0, 7)})` : 'Development build (not from the release channel)';
}

export function describeUpdate(s: UpdateSnapshot, installed: InstalledBuild | null): Row[] {
  const rows: Row[] = [
    { label: 'Plugin build', value: buildLabel(installed) },
    { label: 'Updates', value: `${UPDATE_LABELS[s.kind]} — ${s.message}` },
  ];
  if (s.hint) rows.push({ label: 'What to do', value: s.hint });
  return rows;
}
