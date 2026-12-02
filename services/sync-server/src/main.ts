import { loadConfig } from './config.js';
import { KapiClient } from './kapi.js';
import { installConsoleSanitizer, log } from './logger.js';
import { PassVerifier } from './passes.js';
import { createSyncServer } from './server.js';

installConsoleSanitizer();

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const kapi = new KapiClient(config.kapiSocket, config.secret, config.kapiTimeoutMs);
  const verifier = new PassVerifier(() => kapi.passKeys(), () => Date.now() / 1000);
  const server = createSyncServer(config, {
    kapi,
    verifier,
    now: () => Date.now() / 1000,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('shutdown_started', { signal });
    try {
      await server.destroy();
      log('shutdown_complete');
      process.exitCode = 0;
    } catch (error) {
      log('shutdown_failed', { error: errorName(error) }, 'error');
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await server.listen();
  log('sync_server_listening', { port: config.port });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

main().catch((error: unknown) => {
  log('startup_failed', { error: error instanceof Error ? error.message : 'unknown error' }, 'error');
  process.exitCode = 1;
});
