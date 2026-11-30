// Plugin settings persisted in data.json. data.json lives in the vault's config folder and
// may be synced between devices, so it holds NO credential: only the *name* of the
// SecretStorage entry that holds this device's token (the value stays on the device).

export interface CoreSettings {
  serviceUrl: string;
  tokenSecretName: string;
  timeoutSeconds: number;
  /** Synced: check the update channel once when Obsidian starts. */
  checkUpdatesOnStartup: boolean;
}

export const DEFAULT_SETTINGS: Readonly<CoreSettings> = Object.freeze({
  serviceUrl: '',
  tokenSecretName: '',
  timeoutSeconds: 10,
  checkUpdatesOnStartup: true,
});

export const TIMEOUT_LIMITS = { min: 2, max: 60 } as const;

const SECRET_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Accept whatever is on disk (missing, old or hand-edited) and return only known keys. */
export function sanitizeSettings(raw: unknown): CoreSettings {
  const src = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const serviceUrl = typeof src.serviceUrl === 'string' ? src.serviceUrl.trim().slice(0, 2048) : DEFAULT_SETTINGS.serviceUrl;
  const tokenSecretName =
    typeof src.tokenSecretName === 'string' && SECRET_NAME_RE.test(src.tokenSecretName) && src.tokenSecretName.length <= 64
      ? src.tokenSecretName
      : DEFAULT_SETTINGS.tokenSecretName;
  const t = typeof src.timeoutSeconds === 'number' && Number.isFinite(src.timeoutSeconds) ? Math.round(src.timeoutSeconds) : DEFAULT_SETTINGS.timeoutSeconds;
  const timeoutSeconds = Math.min(TIMEOUT_LIMITS.max, Math.max(TIMEOUT_LIMITS.min, t));
  const checkUpdatesOnStartup =
    typeof src.checkUpdatesOnStartup === 'boolean' ? src.checkUpdatesOnStartup : DEFAULT_SETTINGS.checkUpdatesOnStartup;
  return { serviceUrl, tokenSecretName, timeoutSeconds, checkUpdatesOnStartup };
}
