import { TFile, type App, type CachedMetadata, type EmbedCache, type TAbstractFile } from 'obsidian';

import { defaultClock } from '../client/connection';
import { sha256Bytes } from './hash';

const INDEX_WAIT_MS = 2_000;

interface EmbedIndex {
  path: string;
  links: ReadonlySet<string>;
  digest?: Promise<string | null>;
  restored?: readonly EmbedCache[];
}

/** A restored cache has no source digest. Only accept literal embeds we can
 * corroborate on disk, outside ambiguous Markdown contexts. Never infer new
 * links from text. A changed event supplies the full digest for complex notes. */
export async function verifiedLinks(index: EmbedIndex, data: string): Promise<ReadonlySet<string>> {
  if (index.digest) {
    const hash = await sha256Bytes(new TextEncoder().encode(data));
    return hash === await index.digest ? index.links : new Set();
  }
  const links = new Set<string>();
  const text = data.replace(/\r\n/g, '\n');
  // Skip a complete YAML header. If a code, comment, math or HTML region
  // could contain the literal, wait for Obsidian's next parsed revision.
  const header = /^\uFEFF?---[ \t]*\n(?:[^\n]*\n)*?---[ \t]*\n/.exec(text);
  const start = header?.[0].length ?? 0;
  const ambiguous = text.slice(start).search(/^\uFEFF?---[ \t]*\n|`|~~~|%%|\$|<[a-z!?/]/i);
  for (const embed of index.restored ?? []) {
    const original = embed.original ?? `![[${embed.link}]]`;
    const offset = embed.position?.start.offset ?? text.indexOf(original);
    if (offset < start || ambiguous >= 0 && start + ambiguous < offset) continue;
    if (!/^!\[(?:\[|[^\]\n]*\]\()/.test(original) || !text.startsWith(original, offset)) continue;
    const prefix = text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset);
    if (/^(?: {4}| *\t)|\\$/.test(prefix)) continue;
    links.add(embed.link);
  }
  return links;
}

/** Obsidian restores unchanged notes without emitting changed. Track writes even while signed out. */
export class EmbedIndexes {
  private readonly indexes = new WeakMap<TFile, EmbedIndex>();
  private readonly touched = new WeakSet<TFile>();
  private resolved = false;
  private pending?: { note: TFile; finish(index?: EmbedIndex): void };

  constructor(private readonly app: App) {}

  touch(file: TAbstractFile, created = false): void {
    if (!(file instanceof TFile)) return;
    // Vault load emits create for every existing file before initial resolution.
    if (created && !this.resolved && !this.app.workspace.layoutReady && !this.indexes.has(file)) return;
    this.indexes.delete(file);
    this.touched.add(file);
  }

  /** Obsidian keeps the TFile and does not re-index an ordinary rename. */
  rename(file: TAbstractFile, oldPath: string): void {
    if (!(file instanceof TFile)) return;
    const index = this.indexes.get(file);
    if (index?.path === oldPath) index.path = file.path;
    else if (index) this.touch(file);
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
    if (index) return index;
    if (this.touched.has(note)) return;
    // A late enable can miss resolved. The public per-source map also excludes
    // notes still awaiting their startup re-index when another batch resolves.
    const { metadataCache, workspace } = this.app;
    if (!this.resolved && !workspace.layoutReady) return;
    if (!Object.hasOwn(metadataCache.resolvedLinks, note.path)) return;
    const cache = metadataCache.getFileCache(note);
    if (!cache) return;
    const restored = { path: note.path, links: new Set(cache.embeds?.map(({ link }) => link)), restored: cache.embeds };
    this.indexes.set(note, restored);
    return restored;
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
