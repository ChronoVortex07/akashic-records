import type { EmbedCache, MetadataCache, TFile } from 'obsidian';

import { containsPath } from './accessCleanup';
import { SyncApiError } from './api';
import type { NodeKind, Person } from './contract';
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

export interface CompanionNote extends CompanionNode {
  /** A closed editor may have no live document to attest to an unchanged disk revision. */
  verifyText?: () => Promise<boolean>;
}

/** A committed file and the note whose people verified the common owner. */
export interface CompanionCandidate extends CompanionFile {
  source: CompanionNote;
  /** Every current grantee who can be reached by a companion grant already sees the file. */
  shared: boolean;
  /** Roots whose direct grants the file is missing, starting at the note and walking up its mounts. */
  grantFrom: string[];
}

export interface CompanionSource {
  list(isOpen: () => boolean, selected?: readonly CompanionFile[]): Promise<CompanionCandidate[]>;
  grant(leadRootId: string, items: readonly CompanionCandidate[]): Promise<void>;
}

export interface CompanionEngine {
  readonly userId: string;
  rootForPath(path: string): { rootId: string } | null;
  rootRecord(rootId: string): RootRecord | null;
  shareableNodeId(path: string, kind: NodeKind): string | null;
  fileRevision(path: string): number | null;
  committedFileId(path: string): string | null;
  committedFileVersion(path: string, nodeId: string): string | null;
}

type PeopleOf = (rootId: string) => Promise<Person[]>;

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'avif']);
const NOTE_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'canvas', 'base']);

/** A manager re-shares only what they hold directly. A projected covering
 * lead means the file follows its note (owner ruling B5). */
export function canShare(root: Pick<RootRecord, 'role' | 'leadRootId'>): boolean {
  return root.role === 'owner' || root.role === 'manager' && !root.leadRootId;
}

export function sharingRoot(engine: CompanionEngine, path: string): RootRecord | null {
  const rootId = engine.rootForPath(path)?.rootId;
  const root = rootId === undefined ? null : engine.rootRecord(rootId);
  return root?.state === 'active' && canShare(root) ? root : null;
}

export function companionNote(engine: CompanionEngine, path: string): CompanionNode | null {
  const root = sharingRoot(engine, path);
  const nodeId = root && engine.shareableNodeId(path, 'note');
  return root && nodeId ? { path, rootId: root.rootId, rel: relativePath(root, path), nodeId } : null;
}

/** A folder split leaves the original folder id on the mount. A standalone folder has only a root id. */
export function shareNodeId(engine: CompanionEngine, root: RootRecord, path: string, kind: NodeKind): string | null {
  if (kind === 'folder' && root.path === path) {
    return root.kind === 'folder' ? root.mount?.mountNodeId ?? root.rootId : null;
  }
  return kind === 'file' ? engine.committedFileId(path) : engine.shareableNodeId(path, kind);
}

export function matchesNode(engine: CompanionEngine, node: CompanionNode, kind: NodeKind): boolean {
  const root = sharingRoot(engine, node.path);
  if (!root || root.rootId !== node.rootId || relativePath(root, node.path) !== node.rel) return false;
  const id = shareNodeId(engine, root, node.path, kind);
  return !!id && id === node.nodeId;
}

export function isAttachment(file: TFile): boolean {
  return !NOTE_EXTENSIONS.has(file.extension.toLowerCase());
}

/** A committed version alone misses local replacements awaiting ingestion. */
export function captureFileRevision(engine: CompanionEngine, path: string, nodeId: string): (() => boolean) | null {
  const version = engine.committedFileVersion(path, nodeId);
  const revision = engine.fileRevision(path);
  if (version === null || revision === null) return null;
  return () => engine.fileRevision(path) === revision && engine.committedFileVersion(path, nodeId) === version;
}

export function companionFile(engine: CompanionEngine, file: TFile): CompanionFile | null {
  const { path, name } = file;
  if (!isAttachment(file)) return null;
  const root = sharingRoot(engine, path);
  const nodeId = root && engine.committedFileId(path);
  if (!root || !nodeId) return null;
  const revision = captureFileRevision(engine, path, nodeId);
  if (!revision) return null;
  return { path, rootId: root.rootId, rel: relativePath(root, path), nodeId, name, kind: 'file',
    isImage: IMAGE_EXTENSIONS.has(file.extension.toLowerCase()),
    current: () => file.path === path && revision() };
}

/** The Share dialog captures the exact committed files it will offer, in embed order. */
export async function embeddedCompanions(
  cache: Pick<MetadataCache, 'getFileCache' | 'getFirstLinkpathDest'>,
  note: TFile,
  engine: CompanionEngine,
  peopleOf: PeopleOf,
  noteCurrent: (source: CompanionNode, embed: EmbedCache) => boolean = () => true,
  verifyText?: () => Promise<boolean>,
): Promise<CompanionCandidate[]> {
  const source = companionNote(engine, note.path);
  if (!source) return [];
  const found = new Map<string, CompanionFile>();
  for (const embed of cache.getFileCache(note)?.embeds ?? []) {
    const linkpath = embed.link.split('#')[0];
    if (!linkpath) continue;
    const file = cache.getFirstLinkpathDest(linkpath, note.path);
    const item = file && companionFile(engine, file);
    if (item && noteCurrent(source, embed)) found.set(item.nodeId, {
      ...item,
      current: () => item.current() && noteCurrent(source, embed) &&
        cache.getFileCache(note)?.embeds?.some(({ link }) => link.split('#')[0] === linkpath) === true &&
        cache.getFirstLinkpathDest(linkpath, note.path) === file,
    });
  }
  const candidates = await companionAccess(engine, { ...source, verifyText }, [...found.values()], peopleOf);
  if (candidates.length && verifyText && !await verifyText()) return [];
  return candidates.filter((item) => item.current());
}

/** A larger folder offers no linked files; sharing it proceeds as before. */
export const FOLDER_SCAN_LIMIT = 500;

/** A note's own checks for one offer, prepared before listing. */
export interface NoteCheck {
  current: (source: CompanionNode, embed: EmbedCache) => boolean;
  verifyText?: () => Promise<boolean>;
}

/** The files notes in a folder embed from outside it, each once, offered to the folder's own people. */
export async function folderCompanions(
  cache: Pick<MetadataCache, 'getFileCache' | 'getFirstLinkpathDest'>,
  notes: readonly TFile[],
  folderPath: string,
  engine: CompanionEngine,
  peopleOf: PeopleOf,
  noteCheck: (note: TFile) => NoteCheck | null,
  folderLeads: ReadonlySet<string>,
): Promise<CompanionCandidate[]> {
  if (notes.length > FOLDER_SCAN_LIMIT) return [];
  const found = new Map<string, CompanionCandidate>();
  const ordered = [...notes].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const note of ordered) {
    const check = containsPath(folderPath, note.path) ? noteCheck(note) : null;
    if (check === null) continue;
    for (const item of await embeddedCompanions(cache, note, engine, peopleOf, check.current, check.verifyText)) {
      // The folder's own grant already covers anything inside it.
      if (containsPath(folderPath, item.path) || found.has(item.nodeId)) continue;
      const grantFrom = item.grantFrom.filter((id) => folderLeads.has(id));
      found.set(item.nodeId, { ...item, grantFrom, shared: item.shared || grantFrom.length === 0 });
    }
  }
  return [...found.values()];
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
  while (root?.state === 'active' && canShare(root) && !leads.has(root.rootId)) {
    leads.add(root.rootId);
    root = root.mount ? engine.rootRecord(root.mount.parentRootId) : null;
  }
  return leads;
}

function terminalAccessFailure(error: unknown): boolean {
  return error instanceof SyncApiError && !['network', 'unavailable', 'rate_limited'].includes(error.kind);
}

/** Verify ownership even on first invite, when the note may have no direct grantees yet. */
export async function companionAccess(
  engine: CompanionEngine,
  source: CompanionNote,
  files: readonly CompanionFile[],
  peopleOf: PeopleOf,
): Promise<CompanionCandidate[]> {
  if (!files.length) return [];
  const people = new Map<string, Person[]>();
  const read = async (id: string): Promise<Person[]> => {
    const known = people.get(id);
    if (known) return known;
    // An inaccessible file root excludes its own files. For the source and its
    // ancestors an empty list fails the ownership check for the whole selection.
    const list = await peopleOf(id).catch((error: unknown) => {
      if (terminalAccessFailure(error)) return [];
      throw error;
    });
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
