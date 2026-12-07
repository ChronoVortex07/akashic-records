import { nameKey, validateName } from '@akashic-records/sync-shared';

export type PathClassification = 'note' | 'file' | 'folder' | 'excluded' | 'not-synced';

const ROOT_EXCLUSIONS = new Set(['.trash', 'Akashic Records backups'].map((name) => nameKey(name)));
const SHARED_WITH_ME = nameKey('Shared with me');

function hasSegmentPrefix(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length > 0
    && prefix.length <= path.length
    && prefix.every((part, index) => nameKey(part) === nameKey(path[index] ?? ''));
}

function segments(path: string): string[] | null {
  if (path === '') return [];
  if (path.startsWith('/') || path.endsWith('/')) return null;
  const parts = path.split('/');
  return parts.every((part) => validateName(part) === null) ? parts : null;
}

/** Whether a vault-relative path belongs to device-local space rather than any root. */
export function isAlwaysLocal(path: string, configDir: string): boolean {
  const parts = segments(path);
  if (parts === null) return false;

  const configParts = segments(configDir);
  if (configParts !== null && hasSegmentPrefix(parts, configParts)) return true;
  // An empty config directory marks a root-relative adapter. Vault-top names
  // are not special when they occur inside an arbitrarily placed root.
  if (configDir === '') return false;
  const root = parts[0];
  if (root !== undefined && ROOT_EXCLUSIONS.has(nameKey(root))) return true;
  return parts.length === 1 && root !== undefined && nameKey(root) === SHARED_WITH_ME;
}

/** Classifies a vault-relative path without normalising or rewriting the user's path. */
export function classify(
  path: string,
  kind: 'file' | 'folder',
  configDir: string,
): PathClassification {
  const parts = segments(path);
  if (parts === null) return 'not-synced';
  if (isAlwaysLocal(path, configDir)) return 'excluded';

  if (kind === 'folder') return 'folder';

  const name = parts.at(-1);
  if (name === undefined) return 'not-synced';
  return nameKey(name).endsWith('.md') ? 'note' : 'file';
}

/** Joins one validated name to a validated vault-relative parent path. */
export function childPath(parentPath: string, name: string): string | null {
  if (validateName(name) !== null) return null;
  const parent = segments(parentPath);
  if (parent === null) return null;
  return parent.length === 0 ? name : `${parentPath}/${name}`;
}

export function pathKey(path: string): string {
  return JSON.stringify(path.split('/').map((segment) => nameKey(segment)));
}

/** Makes a user-facing device label safe and bounded for conflict-copy filenames. */
export function sanitizeDeviceLabel(label: string): string {
  const safe = [...label.trim()].map((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint === undefined
      || codePoint < 0x20
      || codePoint === 0x7f
      || '/\\:*?"<>|'.includes(character)
      ? '-'
      : character;
  }).slice(0, 32).join('').trim();
  return safe === '' ? 'this device' : safe;
}

/** Builds a valid conflict-copy path, shortening a maximum-length source stem if necessary. */
export function conflictCopyPath(path: string, deviceLabel: string, ordinal: number): string {
  const slash = path.lastIndexOf('/');
  const parent = slash < 0 ? '' : path.slice(0, slash);
  const name = slash < 0 ? path : path.slice(slash + 1);
  const extensionStart = name.lastIndexOf('.');
  const extension = extensionStart > 0 ? name.slice(extensionStart) : '';
  const stem = extension === '' ? name : name.slice(0, extensionStart);
  const suffix = ` (from ${sanitizeDeviceLabel(deviceLabel)}${ordinal === 1 ? '' : ` ${ordinal}`})${extension}`;
  const characters = [...stem];
  while (characters.length > 0) {
    const candidateName = `${characters.join('')}${suffix}`;
    if (validateName(candidateName) === null) {
      return parent === '' ? candidateName : `${parent}/${candidateName}`;
    }
    characters.pop();
  }
  if (validateName(suffix.trimStart()) !== null) throw new Error('The conflict copy name is not syncable');
  const candidateName = suffix.trimStart();
  return parent === '' ? candidateName : `${parent}/${candidateName}`;
}

/** A one-to-one node-id/local-path index using server-compatible name equality. */
export class PathIndex {
  private readonly pathsById = new Map<string, string>();
  private readonly idsByPath = new Map<string, string>();

  constructor(entries: Iterable<readonly [nodeId: string, path: string]> = []) {
    for (const [nodeId, path] of entries) this.set(nodeId, path);
  }

  set(nodeId: string, path: string): void {
    this.delete(nodeId);
    const key = pathKey(path);
    const displacedId = this.idsByPath.get(key);
    if (displacedId !== undefined) this.pathsById.delete(displacedId);
    this.pathsById.set(nodeId, path);
    this.idsByPath.set(key, nodeId);
  }

  delete(nodeId: string): void {
    const path = this.pathsById.get(nodeId);
    if (path === undefined) return;
    this.pathsById.delete(nodeId);
    this.idsByPath.delete(pathKey(path));
  }

  byId(nodeId: string): string | null {
    return this.pathsById.get(nodeId) ?? null;
  }

  byPath(path: string): string | null {
    return this.idsByPath.get(pathKey(path)) ?? null;
  }
}
