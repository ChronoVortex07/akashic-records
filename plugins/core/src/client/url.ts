// Service URL validation. HTTPS is required except for loopback development servers.

export const CANDIDATE_SERVICE_URL = 'https://api.chronovortex.dev/akashic-records';

export type UrlCheck = { ok: true; url: string } | { ok: false; empty: boolean; reason: string };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function normalizeBaseUrl(input: string): UrlCheck {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, empty: true, reason: 'No service URL configured' };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, empty: false, reason: `Not a valid URL (expected something like ${CANDIDATE_SERVICE_URL})` };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, empty: false, reason: 'The URL must start with https://' };
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: false, empty: false, reason: 'Use https:// for remote services (http:// is only allowed for localhost)' };
  }
  if (url.username || url.password) {
    return { ok: false, empty: false, reason: 'Do not put credentials in the URL; use the access token setting' };
  }
  if (url.search || url.hash) {
    return { ok: false, empty: false, reason: 'The URL must not contain a query string or #fragment' };
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (/\/v\d+$/.test(path)) {
    return { ok: false, empty: false, reason: 'Use the base URL without the /v1 suffix' };
  }
  return { ok: true, url: `${url.protocol}//${url.host}${path}` };
}

export function endpoint(baseUrl: string, path: string): string {
  return `${baseUrl}${path}`;
}
