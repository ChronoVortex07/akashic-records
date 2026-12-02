export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export function log(
  event: string,
  fields: Record<string, unknown> = {},
  level: LogLevel = 'info',
): void {
  process.stdout.write(`${JSON.stringify({ level, event, ...fields })}\n`);
}

export function installConsoleSanitizer(): () => void {
  const originals = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const replacements = {
    log: (() => log('upstream-log', {}, 'info')) as typeof console.log,
    info: (() => log('upstream-log', {}, 'info')) as typeof console.info,
    warn: (() => log('upstream-log', {}, 'warn')) as typeof console.warn,
    error: (() => log('upstream-log', {}, 'error')) as typeof console.error,
    debug: (() => log('upstream-log', {}, 'debug')) as typeof console.debug,
  };
  Object.assign(console, replacements);

  return () => {
    for (const method of Object.keys(originals) as Array<keyof typeof originals>) {
      if (console[method] === replacements[method]) console[method] = originals[method];
    }
  };
}
