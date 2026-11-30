import { normalizePath, type DataAdapter } from 'obsidian';
import type { PluginFolder } from './updater';

const SAFE_NAME = /^[a-z]+(?:\.[a-z]+)+$/;

/** A plugin's own folder (`manifest.dir`) through the vault adapter: works on desktop and mobile. */
export function pluginFolder(adapter: DataAdapter, dir: string): PluginFolder {
  const path = (name: string) => {
    if (!SAFE_NAME.test(name)) throw new Error(`refusing unexpected file name ${name}`);
    return normalizePath(`${dir}/${name}`);
  };
  return {
    async read(name) {
      const p = path(name);
      return (await adapter.exists(p)) ? adapter.readBinary(p) : null;
    },
    async write(name, data) {
      await adapter.writeBinary(path(name), data);
    },
  };
}
