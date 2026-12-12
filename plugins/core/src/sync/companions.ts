import type { EmbedCache, MetadataCache, TFile } from 'obsidian';

import type { Person } from './contract';
import type { RootRecord } from './registry';

/** Vault and root-relative paths are snapshots. Neither one can stand in for the node id. */
export interface CompanionNode {
  readonly path: string;
  readonly rootId: string;
  readonly rel: string;
  readonly nodeId: string;
}

export interface CompanionFile extends CompanionNode {
  name: string;
  kind: 'file';
  isImage: boolean;
  /** Synchronous check of the revision and destination captured for this offer. */
  current(): boolean;
}

/** A committed file and the note whose people verified the common owner. */
export interface CompanionCandidate extends CompanionFile {
  source: CompanionNode;
  /** Every current grantee who can be reached by a companion grant already sees the file. */
  shared: boolean;
  /** Roots whose direct grants the file is missing, starting at the note and walking up its mounts. */
  grantFrom: string[];
}

export interface CompanionSource {
  list(): Promise<CompanionCandidate[]>;
  grant(leadRootId: string, items: readonly CompanionCandidate[]): Promise<void>;
}

export interface CompanionEngine {
  readonly userId: string;
  rootForPath(path: string): { rootId: string } | null;
  rootRecord(rootId: string): RootRecord | null;
  shareableNodeId(path: string, kind: 'note' | 'file'): string | null;
  committedFileId(path: string): string | null;
  committedFileVersion(path: string, nodeId: string): string | null;
}

type PeopleOf = (rootId: string) => Promise<Person[]>;

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'avif']);
const NOTE_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'canvas', 'base']);

export function sharingRoot(engine: CompanionEngine, path: string): RootRecord | null {
  const rootId = engine.rootForPath(path)?.rootId;
  const root = rootId === undefined ? null : engine.rootRecord(rootId);
  return root?.state === 'active' && (root.role === 'owner' || root.role === 'manager') ? root : null;
}

export function companionNote(engine: CompanionEngine, path: string): CompanionNode | null {
  const root = sharingRoot(engine, path);
  const nodeId = root && engine.shareableNodeId(path, 'note');
  return root && nodeId ? { path, rootId: root.rootId, rel: relativePath(root, path), nodeId } : null;
}

export function matchesNode(engine: CompanionEngine, node: CompanionNode, kind: 'note' | 'file'): boolean {
  const root = sharingRoot(engine, node.path);
  if (!root || root.rootId !== node.rootId || relativePath(root, node.path) !== node.rel) return false;
  const id = kind === 'note' ? engine.shareableNodeId(node.path, kind) : engine.committedFileId(node.path);
  return !!id && id === node.nodeId;
}

export function isAttachment(file: TFile): boolean {
  return !NOTE_EXTENSIONS.has(file.extension.toLowerCase());
}

export function companionFile(engine: CompanionEngine, file: TFile): CompanionFile | null {
  const { path, name } = file;
  if (!isAttachment(file)) return null;
  const root = sharingRoot(engine, path);
  const nodeId = root && engine.committedFileId(path);
  if (!root || !nodeId) return null;
  const version = engine.committedFileVersion(path, nodeId);
  const { mtime, size } = file.stat;
  return { path, rootId: root.rootId, rel: relativePath(root, path), nodeId, name, kind: 'file',
    isImage: IMAGE_EXTENSIONS.has(file.extension.toLowerCase()),
    current: () => file.path === path && file.stat.mtime === mtime && file.stat.size === size &&
      version !== null && engine.committedFileVersion(path, nodeId) === version };
}

/** The Share dialog captures the exact committed files it will offer, in embed order. */
export async function embeddedCompanions(
  cache: Pick<MetadataCache, 'getFileCache' | 'getFirstLinkpathDest'>,
  note: TFile,
  engine: CompanionEngine,
  peopleOf: PeopleOf,
  noteCurrent: (source: CompanionNode, embed: EmbedCache) => boolean = () => true,
): Promise<CompanionCandidate[]> {
  const source = companionNote(engine, note.path);
  if (!source) return [];
  const found = new Map<string, CompanionFile>();
  for (const embed of cache.getFileCache(note)?.embeds ?? []) {
    const linkpath = embed.link.split('#')[0];
    if (!linkpath) continue;
    const file = cache.getFirstLinkpathDest(linkpath, note.path);
    const item = file && companionFile(engine, file);
    if (item) found.set(item.nodeId, {
      ...item,
      current: () => item.current() && noteCurrent(source, embed) &&
        cache.getFileCache(note)?.embeds?.some(({ link }) => link.split('#')[0] === linkpath) === true &&
        cache.getFirstLinkpathDest(linkpath, note.path) === file,
    });
  }
  return companionAccess(engine, source, [...found.values()], peopleOf);
}

/** The recipient's flat folder for one note and the files it embeds. */
export function groupFolderName(ownerName: string, noteBasename: string): string {
  return `${ownerName} · ${noteBasename}`;
}

/** A note's name without its extension. */
export function noteBasename(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? name : name.slice(0, dot);
}

/** The companion endpoint copies direct grants, including those on a shareable folder above the note. */
export function companionLeads(engine: CompanionEngine, rootId: string): Set<string> {
  const leads = new Set<string>();
  let root = engine.rootRecord(rootId);
  while (root?.state === 'active' && (root.role === 'owner' || root.role === 'manager') && !leads.has(root.rootId)) {
    leads.add(root.rootId);
    root = root.mount ? engine.rootRecord(root.mount.parentRootId) : null;
  }
  return leads;
}

/** Verify ownership even on first invite, when the note may have no direct grantees yet. */
export async function companionAccess(
  engine: CompanionEngine,
  source: CompanionNode,
  files: readonly CompanionFile[],
  peopleOf: PeopleOf,
): Promise<CompanionCandidate[]> {
  if (!files.length) return [];
  const people = new Map<string, Person[]>();
  const read = async (id: string): Promise<Person[]> => {
    const known = people.get(id);
    if (known) return known;
    const list = await peopleOf(id);
    const role = list.find((p) => p.userId === engine.userId)?.role;
    const verified = role === 'owner' || role === 'manager' ? list : [];
    people.set(id, verified);
    return verified;
  };
  const owner = (list: Person[]) => {
    const owners = list.filter((p) => p.role === 'owner');
    return owners.length === 1 ? owners[0]!.userId : null;
  };
  const ownerId = owner(await read(source.rootId));
  if (!ownerId) return [];
  const result: CompanionCandidate[] = [];
  for (const file of files) {
    if (owner(await read(file.rootId)) === ownerId) result.push({ ...file, source, shared: true, grantFrom: [] });
  }
  for (const id of companionLeads(engine, source.rootId)) {
    const list = await read(id);
    if (owner(list) !== ownerId) return [];
    const direct = list.filter((person) => person.role !== 'owner' && !person.inherited).map((person) => person.userId);
    if (direct.length > 0) {
      const marked = await markShared(result, direct, async (other) => new Set((await read(other)).map((p) => p.userId)));
      for (const [index, item] of marked.entries()) {
        if (item.shared) continue;
        result[index]!.shared = false;
        result[index]!.grantFrom.push(id);
      }
    }
    if (!list.some((person) => person.inherited)) break;
  }
  return result;
}

/** Sets `shared` from each root's people: true when every given grantee already appears there. */
export async function markShared(
  candidates: readonly CompanionCandidate[],
  granteeIds: readonly string[],
  peopleOf: (rootId: string) => Promise<ReadonlySet<string>>,
): Promise<CompanionCandidate[]> {
  const cache = new Map<string, Promise<ReadonlySet<string>>>();
  const result: CompanionCandidate[] = [];
  for (const candidate of candidates) {
    let people = cache.get(candidate.rootId);
    if (people === undefined) {
      people = peopleOf(candidate.rootId);
      cache.set(candidate.rootId, people);
    }
    const reach = await people;
    result.push({ ...candidate, shared: granteeIds.every((id) => reach.has(id)) });
  }
  return result;
}

function relativePath(root: RootRecord, path: string): string {
  if (path === root.path) return '';
  return root.path === '' ? path : path.slice(root.path.length + 1);
}
