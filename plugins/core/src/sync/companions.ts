import type { MetadataCache, TFile } from 'obsidian';

import type { Person } from './contract';
import type { RootRecord } from './registry';
import type { RootActions } from './rootActions';

/** A file a shared note embeds, offered for sharing alongside it. */
export interface CompanionCandidate {
  path: string;
  rootId: string;
  rel: string;
  name: string;
  isImage: boolean;
  /** Every current grantee who can be reached by a companion grant already sees the file. */
  shared: boolean;
  /** Roots whose direct grants the file is missing, starting at the note and walking up its mounts. */
  grantFrom?: string[];
}

/** What the Share dialog needs from the host to offer and apply a note's embedded files. */
export interface CompanionSource {
  list(): Promise<CompanionCandidate[]>;
  /** Grants files embedded later to the people who already have the note (the note's root `leadRootId`). */
  grant(leadRootId: string, items: readonly CompanionCandidate[]): Promise<void>;
}

export interface CompanionEngine {
  rootForPath(path: string): { rootId: string } | null;
  rootRecord(rootId: string): RootRecord | null;
}

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'avif']);
const NOTE_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'canvas', 'base']);

/**
 * The files a note embeds that its sharer can share with it: non-note Akashic files whose root has the note's
 * owner and where the sharer is a manager or the owner, de-duplicated, in embed order. `shared` starts false;
 * `markShared` fills it from the people lists.
 */
export function embeddedCompanions(
  cache: Pick<MetadataCache, 'getFileCache' | 'getFirstLinkpathDest'>,
  note: TFile,
  engine: CompanionEngine,
  links?: ReadonlySet<string>,
): CompanionCandidate[] {
  const noteRoot = rootRecordFor(engine, note.path);
  if (noteRoot === null) return [];
  const seen = new Set<string>();
  const found: CompanionCandidate[] = [];
  for (const embed of cache.getFileCache(note)?.embeds ?? []) {
    if (links && !links.has(embed.link)) continue;
    const linkpath = embed.link.split('#')[0] ?? '';
    if (linkpath === '') continue;
    const file = cache.getFirstLinkpathDest(linkpath, note.path);
    if (file === null || seen.has(file.path)) continue;
    seen.add(file.path);
    const extension = file.extension.toLowerCase();
    if (NOTE_EXTENSIONS.has(extension)) continue;
    const root = rootRecordFor(engine, file.path);
    if (root === null || root.state !== 'active' || root.ownerName !== noteRoot.ownerName) continue;
    if (root.role !== 'owner' && root.role !== 'manager') continue;
    found.push({
      path: file.path,
      rootId: root.rootId,
      rel: relativePath(root, file.path),
      name: file.name,
      isImage: IMAGE_EXTENSIONS.has(extension),
      shared: false,
    });
  }
  return found;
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

/** Inherited people get access through the root that granted it. Invitations aren't people with access. */
export async function companionAccess(
  engine: CompanionEngine,
  leadRootId: string,
  candidates: readonly CompanionCandidate[],
  peopleOf: (rootId: string) => Promise<Person[]>,
): Promise<CompanionCandidate[]> {
  const result = candidates.map((item) => ({ ...item, shared: true, grantFrom: [] as string[] }));
  if (result.length === 0) return result;
  const people = new Map<string, Person[]>();
  const read = async (id: string): Promise<Person[]> => {
    const known = people.get(id);
    if (known) return known;
    const list = await peopleOf(id);
    people.set(id, list);
    return list;
  };
  for (const id of companionLeads(engine, leadRootId)) {
    const list = await read(id);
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

/** Reuse the file roots from the first grant if both direct and inherited people need the same file. */
export async function grantCompanions(
  actions: RootActions,
  leadRootId: string,
  items: readonly CompanionCandidate[],
): Promise<void> {
  const groups = new Map<string, CompanionCandidate[]>();
  for (const item of items) {
    for (const id of item.grantFrom ?? [leadRootId]) {
      const group = groups.get(id) ?? [];
      group.push(item);
      groups.set(id, group);
    }
  }
  const split = new Map<string, string>();
  for (const [id, group] of groups) {
    const ids = await actions.shareCompanions(id, group.map(({ path, rootId, rel, name }) => ({
      rootId: split.get(path) ?? rootId, rel: split.has(path) ? '' : rel, name, kind: 'file',
    })));
    group.forEach((item, index) => split.set(item.path, ids[index]!));
  }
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

function rootRecordFor(engine: CompanionEngine, path: string): RootRecord | null {
  const rootId = engine.rootForPath(path)?.rootId;
  return rootId === undefined ? null : engine.rootRecord(rootId);
}

function relativePath(root: RootRecord, path: string): string {
  if (path === root.path) return '';
  return root.path === '' ? path : path.slice(root.path.length + 1);
}
