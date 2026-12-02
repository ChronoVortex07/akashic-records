import { readFileSync } from 'node:fs';

export interface SyncConfig {
  port: number;
  host: string;
  internalSocket: string;
  kapiSocket: string;
  kapiTimeoutMs: number;
  secret: Buffer;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: NodeJS.ProcessEnv | Record<string, string | undefined>): SyncConfig {
  const internalSocket = required(env, 'SYNC_INTERNAL_SOCKET');
  const kapiSocket = required(env, 'KAPI_INTERNAL_SOCKET');
  const secretFile = required(env, 'SYNC_INTERNAL_SECRET_FILE');
  const host = env.SYNC_HOST ?? '0.0.0.0';
  if (host.length === 0) throw new ConfigError('SYNC_HOST must not be empty');
  const portValue = env.SYNC_PORT ?? '8090';
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ConfigError('SYNC_PORT must be an integer from 1 to 65535');
  }
  const timeoutValue = env.SYNC_KAPI_TIMEOUT_MS ?? '10000';
  const kapiTimeoutMs = Number(timeoutValue);
  if (!Number.isInteger(kapiTimeoutMs) || kapiTimeoutMs < 1) {
    throw new ConfigError('SYNC_KAPI_TIMEOUT_MS must be a positive integer');
  }

  let secret: Buffer;
  try {
    secret = readFileSync(secretFile);
  } catch {
    throw new ConfigError('SYNC_INTERNAL_SECRET_FILE could not be read');
  }
  if (secret.length < 32) {
    throw new ConfigError('SYNC_INTERNAL_SECRET_FILE must contain at least 32 bytes');
  }

  return { port, host, internalSocket, kapiSocket, kapiTimeoutMs, secret };
}

function required(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  name: string,
): string {
  const value = env[name];
  if (value === undefined || value.length === 0) {
    throw new ConfigError(`${name} is required`);
  }
  return value;
}
