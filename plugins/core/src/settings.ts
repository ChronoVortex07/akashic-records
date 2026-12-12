// Plugin settings persisted in data.json. data.json lives in the vault's config folder and
// may be synced between devices, so it holds no credentials or per-install identifiers.

import { Platform } from 'obsidian';
import type { DeviceInfo } from './client/contract';

export interface CoreSettings {
  serviceUrl: string;
  deviceName: string;
  timeoutSeconds: number;
  /** Per-device mobile auto-download threshold in MiB; null follows the server default. */
  mobileDownloadMb: number | null;
  shareLinkedFilesAutomatically: boolean;
}

export interface PlatformFlags {
  isWin: boolean;
  isMacOS: boolean;
  isLinux: boolean;
  isAndroidApp: boolean;
  isIosApp: boolean;
  isTablet: boolean;
  isPhone: boolean;
}

export function platformName(platform: PlatformFlags = Platform): DeviceInfo['platform'] {
  if (platform.isIosApp) return 'ios';
  if (platform.isAndroidApp) return 'android';
  if (platform.isWin) return 'windows';
  if (platform.isMacOS) return 'macos';
  return 'linux';
}

export function defaultDeviceName(platform: PlatformFlags = Platform): string {
  if (platform.isIosApp) return platform.isTablet ? 'iPad' : 'iPhone';
  if (platform.isAndroidApp) return platform.isTablet ? 'Android tablet' : 'Android phone';
  if (platform.isWin) return 'Windows desktop';
  if (platform.isMacOS) return 'Mac desktop';
  return 'Linux desktop';
}

export const DEFAULT_SETTINGS: Readonly<CoreSettings> = Object.freeze({
  serviceUrl: '',
  deviceName: defaultDeviceName(),
  timeoutSeconds: 10,
  mobileDownloadMb: null,
  shareLinkedFilesAutomatically: false,
});

export const TIMEOUT_LIMITS = { min: 2, max: 60 } as const;
const MEBIBYTE = 1_048_576;

/** Resolves the per-device override without ever exceeding the service's current file-size limit. */
export function effectiveMobileDownloadBytes(
  overrideMb: number | null,
  serverDefaultBytes: number,
  maxFileBytes: number,
): number {
  const maximum = Number.isFinite(maxFileBytes) ? Math.max(0, Math.round(maxFileBytes)) : 0;
  const fallback = Number.isFinite(serverDefaultBytes) ? serverDefaultBytes : 0;
  const requested = overrideMb !== null && Number.isFinite(overrideMb)
    ? overrideMb * MEBIBYTE
    : fallback;
  return Math.min(maximum, Math.max(0, Math.round(requested)));
}

/** Accept whatever is on disk (missing, old or hand-edited) and return only known keys. */
export function sanitizeSettings(raw: unknown): CoreSettings {
  const src = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const serviceUrl = typeof src.serviceUrl === 'string' ? src.serviceUrl.trim().slice(0, 2048) : DEFAULT_SETTINGS.serviceUrl;
  const suppliedDeviceName = typeof src.deviceName === 'string' ? [...src.deviceName.trim()].slice(0, 64).join('') : '';
  const deviceName = suppliedDeviceName || DEFAULT_SETTINGS.deviceName;
  const t = typeof src.timeoutSeconds === 'number' && Number.isFinite(src.timeoutSeconds) ? Math.round(src.timeoutSeconds) : DEFAULT_SETTINGS.timeoutSeconds;
  const timeoutSeconds = Math.min(TIMEOUT_LIMITS.max, Math.max(TIMEOUT_LIMITS.min, t));
  const suppliedMobileDownloadMb = src.mobileDownloadMb;
  const mobileDownloadMb = typeof suppliedMobileDownloadMb === 'number' && Number.isFinite(suppliedMobileDownloadMb)
    ? Math.min(2_048, Math.max(0, suppliedMobileDownloadMb))
    : DEFAULT_SETTINGS.mobileDownloadMb;
  const shareLinkedFilesAutomatically = src.shareLinkedFilesAutomatically === true;
  return { serviceUrl, deviceName, timeoutSeconds, mobileDownloadMb, shareLinkedFilesAutomatically };
}
