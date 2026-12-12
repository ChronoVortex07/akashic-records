import { TFile, type App, type CachedMetadata, type EmbedCache, type TAbstractFile } from 'obsidian';

import { defaultClock } from '../client/connection';
import { sha256Bytes } from './hash';

const INDEX_WAIT_MS = 2_000;

interface EmbedIndex {
  path: string;
  links: ReadonlySet<string>;
  digest?: Promise<string | null>;
  restored?: {
    embeds: readonly EmbedCache[];
    nodeId: string | null;
    renamed: boolean;
  };
}

/** Obsidian decides what is an embed. For an untouched restored note we
 * have no digest, so verify each cached occurrence at its exact offsets. */
export async function verifiedLinks(index: EmbedIndex, data: string): Promise<ReadonlySet<string>> {
  if (index.digest) {
    const hash = await sha256Bytes(new TextEncoder().encode(data));
    return hash === await index.digest ? index.links : new Set();
  }
  const links = new Set<string>();
  for (const { link, original, position } of index.restored?.embeds ?? []) {
    const start = position?.start?.offset;
    const end = position?.end?.offset;
    if (!original || !Number.isInteger(start) || start < 0 || end !== start + original.length) continue;
    if (data.startsWith(original, start)) links.add(link);
  }
  return links;
}

/** Obsidian restores unchanged notes without emitting changed. Track writes even while signed out. */
export class EmbedIndexes {
  private readonly indexes = new WeakMap<TFile, EmbedIndex>();
  private readonly touched = new WeakSet<TFile>();
  private resolved = false;
  private pending?: { note: TFile; finish(index?: EmbedIndex): void };

  constructor(private readonly app: App, private readonly noteId: (path: string) => string | null) {}

  touch(file: TAbstractFile, created = false): void {
    if (!(file instanceof TFile)) return;
    // Vault load emits create for every existing file before initial resolution.
    if (created && !this.resolved && !this.app.workspace.layoutReady && !this.indexes.has(file)) return;
    this.indexes.delete(file);
    this.touched.add(file);
  }

  /** Obsidian keeps the TFile on rename and need not emit changed. A closed
   * note may still have its restored metadata listed under the old path. */
  rename(file: TAbstractFile, oldPath: string): void {
    if (!(file instanceof TFile)) return;
    const index = this.indexes.get(file) ?? (file.extension.toLowerCase() === 'md' && this.restore(file, oldPath));
    if (!index || index.path !== oldPath) return this.touch(file);
    if (index.restored) {
      index.restored.nodeId ??= this.noteId(oldPath);
      if (!index.restored.nodeId || this.app.vault.getAbstractFileByPath(file.path) !== file) return this.touch(file);
      index.restored.renamed = true;
    }
    index.path = file.path;
  }

  changed(file: TFile, data: string, cache: CachedMetadata): ReadonlySet<string> {
    this.touched.delete(file);
    const index: EmbedIndex = { path: file.path, links: new Set(cache.embeds?.map(({ link }) => link)) };
    if (index.links.size) index.digest = sha256Bytes(new TextEncoder().encode(data)).catch(() => null);
    this.indexes.set(file, index);
    if (this.pending?.note === file) this.pending.finish(index);
    return index.links;
  }

  resolutionComplete(): void {
    this.resolved = true;
    if (this.pending) {
      const index = this.get(this.pending.note);
      if (index) this.pending.finish(index);
    }
  }

  get(note: TFile): EmbedIndex | undefined {
    const index = this.indexes.get(note);
    if (!index) return this.restore(note, note.path);
    // The sync tree can publish the new path after the vault rename event.
    if (index.restored?.renamed && this.noteId(note.path) !== index.restored.nodeId) return;
    return index;
  }

  private restore(note: TFile, path: string): EmbedIndex | undefined {
    if (this.touched.has(note)) return;
    // A late enable can miss resolved. The public per-source map also excludes
    // notes still awaiting their startup re-index when another batch resolves.
    const { metadataCache, workspace } = this.app;
    if (!this.resolved && !workspace.layoutReady) return;
    if (!Object.hasOwn(metadataCache.resolvedLinks, path) && !Object.hasOwn(metadataCache.resolvedLinks, note.path)) return;
    const cache = metadataCache.getFileCache(note);
    if (!cache) return;
    const embeds = cache.embeds ?? [];
    const restored = { embeds, nodeId: this.noteId(path), renamed: false };
    const index = { path, links: new Set(embeds.map(({ link }) => link)), restored };
    this.indexes.set(note, index);
    return index;
  }

  /** Only one Share dialog can be open. Closing it also releases the pending read. */
  cancelWait(): void {
    this.pending?.finish();
  }

  async forShare(note: TFile): Promise<EmbedIndex | undefined> {
    this.cancelWait();
    const index = this.get(note);
    if (index) return index;
    const clock = defaultClock();
    return new Promise((resolve) => {
      const finish = (result?: EmbedIndex) => {
        clock.clearTimeout(timer);
        this.pending = undefined;
        resolve(result);
      };
      const timer = clock.setTimeout(finish, INDEX_WAIT_MS);
      this.pending = { note, finish };
    });
  }
}
