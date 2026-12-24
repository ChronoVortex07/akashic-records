import type { App, MetadataCache, TFile } from 'obsidian';
import { Notice } from 'obsidian';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  companionLeads,
  embeddedCompanions,
  FOLDER_SCAN_LIMIT,
  folderCompanions,
  groupFolderName,
  markShared,
  type CompanionCandidate,
  type CompanionEngine,
} from '../src/sync/companions';
import type { SyncApi } from '../src/sync/api';
import type { Registry, RootRecord } from '../src/sync/registry';
import { RootActionCoordinator } from '../src/sync/rootActionCoordinator';
import { RootActions, type RootActionEngine } from '../src/sync/rootActions';
import type { RootInfo } from '../src/sync/rootsContract';
import { ShareModal } from '../src/ui/ShareModal';
import { FakeEl } from './stubs/obsidian';
import { flush } from './helpers';

const FOLDER = '1'.repeat(32);
const FOREIGN = '2'.repeat(32);
const VIEWED = '3'.repeat(32);
const LEAD = '4'.repeat(32);
const IMG = '5'.repeat(32);
const DOC = '6'.repeat(32);
const INVITE = '7'.repeat(32);
const NEW_IMG = '8'.repeat(32);
const GRANTEE = '9'.repeat(32);
const ME = 'a'.repeat(32);
const peopleOf = async (rootId: string): Promise<Person[]> => {
  const owner: Person = { userId: ME, displayName: 'Me', role: 'owner', email: null, inherited: false };
  return rootId === FOREIGN ? [{ ...owner, userId: 'other' }, { ...owner, role: 'manager' }] : [owner];
};

function rootRecord(rootId: string, path: string, over: Partial<RootRecord> = {}): RootRecord {
  return {
    rootId, name: path.slice(path.lastIndexOf('/') + 1), kind: 'folder', role: 'owner', ownerName: 'Me',
    storeName: `store-${rootId}`, path, state: 'active', ...over,
  };
}

function file(path: string): TFile {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return { path, name, stat: { mtime: 1, size: 1 }, basename: name.slice(0, dot), extension: name.slice(dot + 1) } as unknown as TFile;
}

/** A fake engine: roots are matched by path prefix. */
function fakeEngine(records: RootRecord[]): CompanionEngine {
  const held = (path: string) => records.find((record) =>
    record.path === path || path.startsWith(`${record.path}/`)) ?? null;
  return {
    userId: ME,
    shareableNodeId: (path) => `node:${path}`,
    committedFileId: (path) => `node:${path}`,
    fileRevision: () => 0,
    committedFileVersion: () => 'version',
    rootForPath: (path) => { const record = held(path); return record === null ? null : { rootId: record.rootId }; },
    rootRecord: (rootId) => records.find((record) => record.rootId === rootId) ?? null,
  };
}

function fakeCache(note: TFile, links: string[], files: Record<string, TFile>) {
  return {
    getFileCache: (target: TFile) => target.path === note.path
      ? { embeds: links.map((link) => ({ link, original: `![[${link}]]`, displayText: link })) } : null,
    getFirstLinkpathDest: (link: string) => files[link] ?? null,
  } as unknown as MetadataCache;
}

const NOTE = file('Notes/Plan.md');
const IMG_A = file('Notes/a.png');
const IMG_B = file('Notes/media/b.jpg');
const PDF = file('Notes/c.pdf');
const records = [
  rootRecord(FOLDER, 'Notes'),
  rootRecord(FOREIGN, 'Other/x.png', { kind: 'file', ownerName: 'Alex', role: 'manager' }),
  rootRecord(VIEWED, 'View/y.png', { kind: 'file', role: 'viewer' }),
];

describe('embedded companions', () => {
  it('embeds of a note are offered ticked', async () => {
    const engine = fakeEngine(records);
    const cache = fakeCache(NOTE, ['a.png', 'media/b.jpg', 'a.png', 'c.pdf'],
      { 'a.png': IMG_A, 'media/b.jpg': IMG_B, 'c.pdf': PDF });
    const found = await embeddedCompanions(cache, NOTE, engine, peopleOf);
    // De-duplicated, in embed order, with the path inside its root.
    expect(found.map(({ path, rel, name, isImage, rootId }) => ({ path, rel, name, isImage, rootId }))).toEqual([
      { path: 'Notes/a.png', rel: 'a.png', name: 'a.png', isImage: true, rootId: FOLDER },
      { path: 'Notes/media/b.jpg', rel: 'media/b.jpg', name: 'b.jpg', isImage: true, rootId: FOLDER },
      { path: 'Notes/c.pdf', rel: 'c.pdf', name: 'c.pdf', isImage: false, rootId: FOLDER },
    ]);

    const images = await openModal(found.slice(0, 2));
    expect(rowText(images.modal)).toBe('Also share 2 images it uses');
    expect(box(images.modal).checked).toBe(true);
    const one = await openModal(found.slice(0, 1));
    expect(rowText(one.modal)).toBe('Also share 1 image it uses');
    const mixed = await openModal(found);
    expect(rowText(mixed.modal)).toBe('Also share 3 files it uses');
    const single = await openModal(found.slice(2));
    expect(rowText(single.modal)).toBe('Also share 1 file it uses');

    await invite(mixed.modal, 'sam@example.com');
    expect(mixed.shareItem).toHaveBeenCalledExactlyOnceWith(
      { rootId: LEAD, rel: '', name: 'Plan.md', kind: 'file' },
      {
        email: 'sam@example.com', role: 'editor', withRoots: [],
        companions: found.map((item) => ({ ...item, kind: 'file', nodeId: `node:${item.path}`,
          source: { rootId: FOLDER, rel: 'Plan.md', path: NOTE.path, nodeId: 'node:Notes/Plan.md' } })),
      },
    );
  });

  it('local, foreign and note embeds are not offered', async () => {
    const local = file('Scratch/local.png');
    const sibling = file('Notes/Other.md');
    const canvas = file('Notes/Map.canvas');
    const foreign = file('Other/x.png');
    const viewed = file('View/y.png');
    const cache = fakeCache(NOTE, ['local.png', 'Other.md', 'Map.canvas', 'x.png', 'y.png', 'gone.png', 'a.png#frag'], {
      'local.png': local, 'Other.md': sibling, 'Map.canvas': canvas, 'x.png': foreign, 'y.png': viewed, 'a.png': IMG_A,
    });
    const found = await embeddedCompanions(cache, NOTE, fakeEngine(records), peopleOf);
    expect(found.map(({ path }) => path)).toEqual(['Notes/a.png']);
  });

  it('an unticked embed is not shared', async () => {
    const opened = await openModal([candidate('a.png', true), candidate('b.png', true)]);
    // One box for the row, then one per file; all start ticked.
    expect(boxes(opened.modal).map((element) => element.checked)).toEqual([true, true, true]);
    const second = boxes(opened.modal)[2]!;
    second.checked = false;
    second.click();
    await invite(opened.modal, 'sam@example.com');
    const sent = opened.shareItem.mock.calls[0]![1];
    expect(sent.companions?.map(({ name }) => name)).toEqual(['a.png']);
  });

  it('shows even files current readers have and lets a new invitation omit each one', async () => {
    const opened = await openModal([candidate('old.png', true, true), candidate('new.png', true)], {
      people: [{ userId: GRANTEE, displayName: 'Sam', role: 'editor', email: null, inherited: false }],
    });
    expect(boxes(opened.modal).map((box) => box.checked)).toEqual([true, true, true]);
    const old = boxes(opened.modal)[1]!;
    old.checked = false;
    old.click();
    await invite(opened.modal, 'lee@example.com');
    expect(opened.shareItem.mock.calls[0]![1].companions?.map((file) => file.name)).toEqual(['new.png']);
  });

  it('new embeds are offered next time and granted to current people only', async () => {
    (Notice as unknown as { messages: string[] }).messages.length = 0;
    const shown = [candidate('old.png', true, true), candidate('new.png', true, false)];
    const grant = vi.fn(async () => undefined);
    const opened = await openModal(shown, {
      people: [{ userId: GRANTEE, displayName: 'Sam', role: 'editor', email: 's@example.com', inherited: false }],
      grant,
    });
    expect(rowText(opened.modal)).toBe('Also share 2 images it uses');
    descendants(opened.modal.contentEl as unknown as FakeEl)
      .find((element) => element.tagName === 'button' && element.textContent === 'Done')!.click();
    await flush();
    expect(grant).toHaveBeenCalledExactlyOnceWith(LEAD, [expect.objectContaining({ name: 'new.png' })]);
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([]);

    // The people list decides what "shared" means: only a file every current grantee reaches counts.
    const peopleOf = vi.fn(async (rootId: string) => new Set(rootId === IMG ? [GRANTEE] : []));
    const marked = await markShared(
      [{ ...candidate('old.png', true), rootId: IMG }, { ...candidate('new.png', true), rootId: NEW_IMG }],
      [GRANTEE],
      peopleOf,
    );
    expect(marked.map(({ name, shared }) => ({ name, shared }))).toEqual([
      { name: 'old.png', shared: true }, { name: 'new.png', shared: false },
    ]);
  });

  it('rejects a selection of a file the manager holds only through its note', async () => {
    const fx = actions();
    const image = { ...candidate('b.png', true), rootId: IMG, rel: '' };
    Object.assign(fx.engine.rootRecord(IMG)!, { role: 'manager', leadRootId: LEAD });
    const invite = { email: 'sam@example.com', role: 'editor' as const, withRoots: [] };
    await expect(fx.actions.shareItem(image, invite)).rejects.toThrow();
    await expect(fx.actions.shareItem({ rootId: LEAD, rel: '', name: 'Plan.md', kind: 'file' },
      { ...invite, companions: [image] })).rejects.toThrow();
    await expect(fx.actions.shareCompanions(LEAD, [image])).rejects.toThrow();
    expect(fx.api.invite).not.toHaveBeenCalled();
    expect(fx.api.grantCompanions).not.toHaveBeenCalled();
  });

  it('later embeds are split and granted to the lead root through the engine', async () => {
    const fx = actions();
    const ids = await fx.actions.shareCompanions(LEAD, [
      candidate('a.png', true),
      { ...candidate('b.png', true), rootId: IMG, rel: '' },
    ]);
    expect(fx.api.splitRoot).toHaveBeenCalledExactlyOnceWith(FOLDER, 'node:Notes/a.png', expect.any(String), expect.any(String), expect.any(Object));
    expect(fx.api.grantCompanions).toHaveBeenCalledExactlyOnceWith(LEAD, ids, expect.any(Object));
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(IMG);
  });

  it('invite splits each ticked companion into a file root and passes their ids', async () => {
    const fx = actions();
    await fx.actions.shareItem(
      { rootId: LEAD, rel: '', name: 'Plan.md', kind: 'file' },
      { email: 'sam@example.com', role: 'editor', withRoots: [], companions: [
        candidate('a.png', true),
        { ...candidate('b.png', true), rootId: IMG, rel: '' },
      ] },
    );
    const split = (await fx.api.splitRoot.mock.results[0]!.value as RootInfo).id;
    expect(fx.api.invite).toHaveBeenCalledExactlyOnceWith(LEAD, 'sam@example.com', 'editor', [split, IMG], expect.any(Object));
  });
});

describe('folder companions', () => {
  const ONE = file('Notes/Shared/One.md');
  const TWO = file('Notes/Shared/Two.md');
  const OUTSIDE = file('Notes/a.png');
  const INSIDE = file('Notes/Shared/in.png');
  const folderCache = (embeds: Record<string, string[]>, files: Record<string, TFile>) => ({
    getFileCache: (target: TFile) => ({ embeds: (embeds[target.path] ?? []).map((link) => ({ link, original: `![[${link}]]`, displayText: link })) }),
    getFirstLinkpathDest: (link: string) => files[link] ?? null,
  }) as unknown as MetadataCache;
  const check = () => ({ current: () => true });

  it('a folder offers outside files its notes embed, each once', async () => {
    const engine = fakeEngine(records);
    const cache = folderCache({ [TWO.path]: ['a.png'], [ONE.path]: ['a.png', 'Shared/in.png'] },
      { 'a.png': OUTSIDE, 'Shared/in.png': INSIDE });
    const found = await folderCompanions(cache, [TWO, ONE], 'Notes/Shared', engine, peopleOf, check, companionLeads(engine, FOLDER));
    expect(found.map(({ path, source }) => [path, source.path])).toEqual([['Notes/a.png', 'Notes/Shared/One.md']]);
  });

  it('a folder over the scan limit offers nothing', async () => {
    const engine = fakeEngine(records);
    const notes = Array.from({ length: FOLDER_SCAN_LIMIT + 1 }, (_, i) => file(`Notes/Shared/N${i}.md`));
    const cache = folderCache(Object.fromEntries(notes.map((note) => [note.path, ['a.png']])), { 'a.png': OUTSIDE });
    expect(FOLDER_SCAN_LIMIT).toBe(500);
    await expect(folderCompanions(cache, notes, 'Notes/Shared', engine, peopleOf, check, companionLeads(engine, FOLDER)))
      .resolves.toEqual([]);
  });

  it('later folder embeds go only to the folder leads', async () => {
    const NESTED = 'b'.repeat(32);
    const SAM = 'c'.repeat(32);
    const GAIL = 'e'.repeat(32);
    const engine = fakeEngine([
      rootRecord(NESTED, 'Notes/Shared/Sub', { mount: { parentRootId: FOLDER, mountNodeId: 'node:Notes/Shared/Sub' } }),
      ...records,
    ]);
    const owner: Person = { userId: ME, displayName: 'Me', role: 'owner', email: null, inherited: false };
    const people = async (rootId: string): Promise<Person[]> => rootId === NESTED
      ? [owner, { ...owner, userId: SAM, role: 'editor' }, { ...owner, userId: GAIL, role: 'viewer', inherited: true }]
      : [owner, { ...owner, userId: GAIL, role: 'viewer' }];
    const note = file('Notes/Shared/Sub/Deep.md');
    const cache = folderCache({ [note.path]: ['a.png'] }, { 'a.png': OUTSIDE });
    const direct = await embeddedCompanions(cache, note, engine, people);
    expect(direct.map(({ grantFrom, shared }) => ({ grantFrom, shared }))).toEqual([{ grantFrom: [NESTED], shared: false }]);
    const found = await folderCompanions(cache, [note], 'Notes/Shared', engine, people, check, companionLeads(engine, FOLDER));
    expect(found.map(({ grantFrom, shared }) => ({ grantFrom, shared }))).toEqual([{ grantFrom: [], shared: true }]);
  });

  const folderTarget = { rootId: FOLDER, rel: 'Sub', name: 'Sub', kind: 'folder' as const };
  const fromNote = (item: CompanionCandidate, notePath: string): CompanionCandidate => ({
    ...item, source: { path: notePath, nodeId: `node:${notePath}`, rootId: FOLDER, rel: notePath.slice('Notes/'.length) },
    grantFrom: [FOLDER],
  });

  it('folder invite splits the folder and each ticked companion, then invites once with their roots', async () => {
    const fx = actions();
    const folderRoot = await fx.actions.shareItem(folderTarget, {
      email: 'sam@example.com', role: 'viewer', withRoots: [], companions: [
        fromNote(candidate('a.png', true), 'Notes/Sub/One.md'),
        fromNote({ ...candidate('b.png', true), rootId: IMG, rel: '' }, 'Notes/Sub/Two.md'),
      ],
    });
    expect(fx.api.splitRoot.mock.calls[0]!.slice(0, 2)).toEqual([FOLDER, 'node:Notes/Sub']);
    const imageRoot = (await fx.api.splitRoot.mock.results[1]!.value as RootInfo).id;
    expect(fx.api.invite).toHaveBeenCalledExactlyOnceWith(folderRoot, 'sam@example.com', 'viewer', [imageRoot, IMG], expect.any(Object));
  });

  it('a source note moved out of the folder before Invite shares nothing', async () => {
    const fx = actions();
    await expect(fx.actions.shareItem(folderTarget, {
      email: 'sam@example.com', role: 'viewer', withRoots: [],
      companions: [fromNote(candidate('a.png', true), 'Notes/Elsewhere/One.md')],
    })).rejects.toThrow('The shared note changed');
    expect(fx.api.splitRoot).not.toHaveBeenCalled();
    expect(fx.api.invite).not.toHaveBeenCalled();
  });

  it('a folder lists the files its notes use', async () => {
    const api = {
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ConstructorParameters<typeof ShareModal>[1];
    const modal = new ShareModal({} as App, api, { rootId: FOLDER, rel: 'Sub', name: 'Sub', kind: 'folder' }, 0,
      () => true, () => undefined, null, vi.fn() as never, undefined,
      { list: async () => [candidate('a.png', true)], grant: async () => undefined });
    modal.open();
    await flush();
    expect(rowText(modal)).toBe('Also share 1 image its notes use');
  });
});

describe('recipient group folder', () => {
  beforeEach(() => { (Notice as unknown as { messages: string[] }).messages.length = 0; });

  it('a companion claim that throws releases the lead claim and a retry can claim again', async () => {
    const fx = actions({
      invitation: { id: INVITE, vaultId: LEAD, vaultName: 'Plan.md', fromName: 'Alex', role: 'editor', createdAt: '',
        companions: [{ rootId: IMG, name: 'img.png', kind: 'file' }] },
      roots: [info(LEAD, 'Plan.md'), info(IMG, 'img.png')],
    });
    const busy = fx.coordinator.claim(IMG);
    await expect(fx.actions.acceptInvitation(INVITE)).rejects.toThrow(/already pending/);
    // The lead's claim was released: nothing waits on it and it can be claimed again.
    await expect(fx.coordinator.wait(LEAD)).resolves.toBe('cancelled');
    expect(fx.api.acceptInvitation).not.toHaveBeenCalled();
    busy.cancel();
    const accepted = await fx.actions.acceptInvitation(INVITE);
    expect(accepted.path).toBe('Shared with me/Alex · Plan/Plan.md');
  });

  it('a folder lead group folder keeps its full name', async () => {
    const fx = actions({
      invitation: { id: INVITE, vaultId: LEAD, vaultName: 'v1.2 notes', fromName: 'Alex', role: 'editor', createdAt: '',
        companions: [{ rootId: IMG, name: 'img.png', kind: 'file' }] },
      roots: [{ ...info(LEAD, 'v1.2 notes'), kind: 'folder' }, info(IMG, 'img.png')],
    });
    fx.api.acceptInvitation.mockResolvedValue({ vault: { id: LEAD, name: 'v1.2 notes', role: 'editor', ownerName: 'Alex' } });
    const accepted = await fx.actions.acceptInvitation(INVITE);
    expect(accepted.path).toBe('Shared with me/Alex · v1.2 notes/v1.2 notes');
  });

  it('names the folder after the owner and the note', () => {
    expect(groupFolderName('Alex', 'Plan')).toBe('Alex · Plan');
  });

  it('group accept places the note and its files flat in one folder', async () => {
    const fx = actions({
      invitation: { id: INVITE, vaultId: LEAD, vaultName: 'Plan.md', fromName: 'Alex', role: 'editor', createdAt: '',
        companions: [{ rootId: IMG, name: 'img.png', kind: 'file' }, { rootId: DOC, name: 'img.png', kind: 'file' }] },
      roots: [
        info(LEAD, 'Plan.md'), info(IMG, 'img.png'), info(DOC, 'img.png'),
      ],
    });
    const accepted = await fx.actions.acceptInvitation(INVITE);
    expect(accepted.path).toBe('Shared with me/Alex · Plan/Plan.md');
    expect(fx.placed).toEqual([
      'Shared with me/Alex · Plan/Plan.md',
      'Shared with me/Alex · Plan/img.png',
      // Keep-both: a second file with the same name beside the first.
      'Shared with me/Alex · Plan/img.png (2)',
    ]);
    expect(fx.api.putPlacement).toHaveBeenCalledWith(IMG, 'Shared with me/Alex · Plan/img.png');
    // `![[img.png]]` in the placed note resolves to the placed file beside it.
    const resolve = (link: string, from: string) => {
      const folder = from.slice(0, from.lastIndexOf('/'));
      return fx.placed.find((path) => path === `${folder}/${link}`) ?? null;
    };
    expect(resolve('img.png', accepted.path)).toBe('Shared with me/Alex · Plan/img.png');
    expect(fx.api.acceptInvitation).toHaveBeenCalledOnce();
  });

  it('a companion whose parent is held is mounted, not placed in the group folder', async () => {
    const mountedImage: RootInfo = { ...info(NEW_IMG, 'b.png'), parent: { rootId: FOLDER, mountNodeId: 'node:Notes/b.png' } };
    const fx = actions({
      invitation: { id: INVITE, vaultId: LEAD, vaultName: 'Plan.md', fromName: 'Alex', role: 'editor', createdAt: '',
        companions: [{ rootId: NEW_IMG, name: 'b.png', kind: 'file' }, { rootId: DOC, name: 'c.pdf', kind: 'file' }] },
      roots: [info(LEAD, 'Plan.md'), mountedImage, info(DOC, 'c.pdf')],
    });
    const accepted = await fx.actions.acceptInvitation(INVITE);
    expect(fx.engine.mountRoot).toHaveBeenCalledExactlyOnceWith(mountedImage, { [NEW_IMG]: 1 });
    expect(accepted.path).toBe('Shared with me/Alex · Plan/Plan.md');
    expect(fx.placed).toEqual(['Shared with me/Alex · Plan/Plan.md', 'Shared with me/Alex · Plan/c.pdf']);
    expect(fx.api.putPlacement.mock.calls.map(([rootId]) => rootId)).toEqual([LEAD, DOC]);
  });

  it('group folder keeps both when the folder name is taken', async () => {
    const fx = actions({
      invitation: { id: INVITE, vaultId: LEAD, vaultName: 'Plan.md', fromName: 'Alex', role: 'editor', createdAt: '',
        companions: [{ rootId: IMG, name: 'img.png', kind: 'file' }] },
      roots: [info(LEAD, 'Plan.md'), info(IMG, 'img.png')],
      taken: ['Shared with me/Alex · Plan/img.png'],
    });
    const accepted = await fx.actions.acceptInvitation(INVITE);
    expect(accepted.path).toBe('Shared with me/Alex · Plan (2)/Plan.md');
    expect(fx.placed[1]).toBe('Shared with me/Alex · Plan (2)/img.png');
  });
});

// ---- helpers ----

function candidate(name: string, isImage: boolean, shared = false): CompanionCandidate {
  const path = 'Shared with me/Alex · Plan.md';
  return { path: `Notes/${name}`, rootId: FOLDER, rel: name, name, isImage, shared, kind: 'file', current: () => true,
    nodeId: `node:Notes/${name}`, source: { path, nodeId: `node:${path}`, rootId: LEAD, rel: '' },
    grantFrom: shared ? [] : [LEAD] };
}

function info(id: string, name: string): RootInfo {
  return { id, name, kind: 'file', role: 'editor', ownerName: 'Alex', parent: null, leadRootId: null };
}

type Person = Awaited<ReturnType<SyncApi['people']>>['people'][number];

async function openModal(
  candidates: CompanionCandidate[],
  options: { people?: Person[]; grant?: (lead: string, items: CompanionCandidate[]) => Promise<void> } = {},
) {
  const api = {
    people: vi.fn(async () => ({ people: options.people ?? [], invitations: [] })),
    invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
  } as unknown as ConstructorParameters<typeof ShareModal>[1];
  const shareItem = vi.fn(async (_target: unknown, _invite: { companions?: { name: string }[] }) => LEAD);
  const modal = new ShareModal(
    {} as App, api, { rootId: LEAD, rel: '', name: 'Plan.md', kind: 'file' }, 0, () => true, () => undefined, null,
    shareItem as never, undefined,
    { list: async () => candidates, grant: options.grant ?? (async () => undefined) },
  );
  modal.open();
  await flush();
  return { modal, shareItem, api };
}

const descendants = (element: FakeEl): FakeEl[] => [...element.children, ...element.children.flatMap(descendants)];
const boxes = (modal: ShareModal) => descendants(modal.contentEl as unknown as FakeEl)
  .filter((element) => element.tagName === 'input' && (element as unknown as { type: string }).type === 'checkbox') as
    Array<FakeEl & { checked: boolean }>;
function box(modal: ShareModal) {
  const [first] = boxes(modal);
  if (first === undefined) throw new Error('no embeds checkbox');
  return first;
}
function rowText(modal: ShareModal): string {
  const row = descendants(modal.contentEl as unknown as FakeEl).find((element) => element.cls.includes('akashic-share-embeds-title'));
  if (row === undefined) throw new Error('no embeds row');
  return row.textContent;
}
async function invite(modal: ShareModal, address: string) {
  const email = descendants(modal.contentEl as unknown as FakeEl).find((element) => element.cls.includes('akashic-share-email'))!;
  email.value = address;
  email.input();
  descendants(modal.contentEl as unknown as FakeEl)
    .find((element) => element.tagName === 'button' && element.textContent === 'Invite')!.click();
  await flush();
}

function actions(options: { invitation?: unknown; roots?: RootInfo[]; taken?: string[] } = {}) {
  const placed: string[] = [];
  const held = new Map<string, RootRecord>([
    [LEAD, rootRecord(LEAD, 'Shared with me/Alex · Plan.md', { kind: 'file', role: 'owner' })],
    [FOLDER, rootRecord(FOLDER, 'Notes')],
    [IMG, rootRecord(IMG, 'Notes/b.png', { kind: 'file' })],
  ]);
  const taken = new Set(options.taken ?? []);
  const engine = {
    ...fakeEngine([...held.values()].reverse()),
    pendingMount: () => undefined,
    fileContentCommitted: async () => true,
    rootRecord: (id: string) => held.get(id) ?? null,
    createRootRecord: (root: RootInfo, path: string) => rootRecord(root.id, path, {
      name: root.name, kind: root.kind, role: root.role, ownerName: root.ownerName }),
    placementAvailable: vi.fn(async (path: string) => !taken.has(path) && !placed.includes(path)),
    nodeIdForPath: vi.fn(async (path: string) => `node:${path}`),
    startRoot: vi.fn(async (record: RootRecord) => { placed.push(record.path); }),
    resumeRegrant: async () => null,
    mountRoot: vi.fn(async (_root: RootInfo) => undefined),
  };
  const api = {
    acceptInvitation: vi.fn(async () => ({ vault: { id: LEAD, name: 'Plan.md', role: 'editor', ownerName: 'Alex' } })),
    myInvitations: vi.fn(async () => ({ invitations: [options.invitation ?? {
      id: INVITE, vaultId: LEAD, vaultName: 'Plan.md', fromName: 'Alex', role: 'editor', createdAt: '', companions: [] }] })),
    listRoots: vi.fn(async () => options.roots ?? []),
    putPlacement: vi.fn(async (_rootId: string, _path: string) => undefined),
    splitRoot: vi.fn(async (_root: string, _node: string, newRootId: string): Promise<RootInfo> =>
      info(newRootId, 'split')),
    invite: vi.fn(async () => ({}) as never),
    grantCompanions: vi.fn(async () => undefined),
  };
  const coordinator = new RootActionCoordinator();
  const instance = new RootActions({
    engine: engine as unknown as RootActionEngine,
    registry: { stopVersions: async () => ({ [NEW_IMG]: 1 }) } as Registry,
    api: api as never,
    prompt: vi.fn(async () => null),
    coordinator,
  });
  return { actions: instance, api, engine, placed, coordinator };
}
