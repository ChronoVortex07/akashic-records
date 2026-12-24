import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { Menu, Modal, Notice, Vault, type App, type PluginManifest } from 'obsidian';
import AkashicRecordsPlugin from '../src/main';
import { SyncApiError, type SyncApi } from '../src/sync/api';
import { ROLE_INHERITED_MESSAGE } from '../src/ui/personAccess';
import type { Invitation } from '../src/sync/contract';
import type { SyncEngine } from '../src/sync/engine';
import type { Binding } from '../src/sync/store';
import { RootActionCoordinator } from '../src/sync/rootActionCoordinator';
import { createRootActionPrompt, RootActions, SplitBusyError, type RootActionEngine, type RootActionsApi } from '../src/sync/rootActions';
import { ShareModal } from '../src/ui/ShareModal';
import { FakeEl } from './stubs/obsidian';
import { BASE, deferred, flush } from './helpers';

const VAULT_ID = '1'.repeat(32);
const USER_ID = '2'.repeat(32);
const NESTED_ID = '7'.repeat(32);
type ShareItemFn = NonNullable<ConstructorParameters<typeof ShareModal>[7]>;

type ShareApiStub = Pick<SyncApi, 'people' | 'invite' | 'withdrawInvitation' | 'setRole' | 'removePerson'>;
type PeopleViewStub = Awaited<ReturnType<SyncApi['people']>>;
const folderTarget = (name: string, rel = '', kind: 'folder' | 'file' = 'folder') =>
  ({ rootId: VAULT_ID, rel, name, kind });
type InputEl = FakeEl & { value: string; input(): void };
type StubMenuItem = {
  title: string;
  checked: boolean;
  warning: boolean;
  callback: (() => unknown) | null;
};
type StubMenu = { items: StubMenuItem[] };
const menuState = Menu as unknown as { shown: StubMenu | null };
const noticeMessages = () => (Notice as unknown as { messages: string[] }).messages;

const rootOf = (modal: ShareModal) => modal.contentEl as unknown as FakeEl;
const textOf = (modal: ShareModal) => rootOf(modal).textContent;
const hasClass = (element: FakeEl, className: string) => element.cls.split(' ').includes(className);
const descendants = (element: FakeEl): FakeEl[] => [
  ...element.children,
  ...element.children.flatMap((child) => descendants(child)),
];
const elementsWithClass = (modal: ShareModal, className: string) =>
  descendants(rootOf(modal)).filter((element) => hasClass(element, className));
const elementWithClass = (modal: ShareModal, className: string) => {
  const element = elementsWithClass(modal, className)[0];
  if (element === undefined) throw new Error(`no .${className} element`);
  return element;
};
const buttonWithText = (modal: ShareModal, text: string) => {
  const button = descendants(rootOf(modal)).find((element) =>
    element.tagName === 'button' && element.textContent === text);
  if (button === undefined) throw new Error(`no ${text} button`);
  return button;
};
const rowWithText = (modal: ShareModal, text: string) => {
  const row = elementsWithClass(modal, 'akashic-share-row').find((element) =>
    element.textContent.includes(text));
  if (row === undefined) throw new Error(`no row containing ${text}`);
  return row;
};
const controlsOf = (modal: ShareModal) => descendants(rootOf(modal)).filter((element) =>
  element.tagName === 'button' || element.tagName === 'input');
const shownMenu = () => {
  const menu = menuState.shown;
  if (menu === null) throw new Error('no shown menu');
  return menu;
};
const menuItem = (title: string) => {
  const item = shownMenu().items.find((candidate) => candidate.title === title);
  if (item === undefined) throw new Error(`no ${title} menu item`);
  return item;
};

function setupPlugin() {
  const workspaceHandlers = new Map<string, (...args: unknown[]) => unknown>();
  let activeFile: { path: string } | null = null;
  const secrets = new Map<string, string>();
  const app = {
    pluginData: { serviceUrl: BASE, deviceName: 'Linux desktop', timeoutSeconds: 10 },
    vault: new Vault(),
    secretStorage: {
      getSecret: (name: string) => secrets.get(name) ?? null,
      setSecret: (name: string, value: string) => secrets.set(name, value),
    },
    loadLocalStorage: () => '0123456789abcdef',
    saveLocalStorage: vi.fn(),
    workspace: {
      containerEl: { doc: { visibilityState: 'visible' } as Document },
      onLayoutReady: vi.fn(),
      detachLeavesOfType: vi.fn(),
      on: vi.fn((name: string, callback: (...args: unknown[]) => unknown) => {
        workspaceHandlers.set(name, callback);
        return { id: 1, name, callback };
      }),
      getActiveFile: vi.fn(() => activeFile),
    },
  };
  const plugin = new AkashicRecordsPlugin(
    app as unknown as App,
    { id: 'akashic-records' } as PluginManifest,
  );
  return {
    plugin,
    workspaceHandlers,
    setActiveFile: (file: { path: string } | null) => { activeFile = file; },
  };
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('window', { open: vi.fn(), setTimeout, clearTimeout });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('share modal', () => {
  beforeEach(() => {
    menuState.shown = null;
    noticeMessages().length = 0;
  });

  it('drops a people response for a captured root generation after the account changes', async () => {
    const response = deferred<PeopleViewStub>();
    const api: ShareApiStub = {
      people: vi.fn(() => response.promise),
      invite: vi.fn(),
      withdrawInvitation: vi.fn(),
      setRole: vi.fn(),
      removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    let generation = 4;
    const modal = new ShareModal(
      {} as App,
      api,
      folderTarget('Research'),
      generation,
      (context) => context.rootId === VAULT_ID && context.generation === generation,
    );
    modal.open();

    generation++;
    response.resolve({
      people: [{
        userId: USER_ID,
        displayName: 'Alex',
        role: 'owner',
        email: 'alex@example.com',
        inherited: false,
      }],
      invitations: [],
    });
    await flush();

    expect(api.people).toHaveBeenCalledExactlyOnceWith(VAULT_ID);
    expect(textOf(modal)).not.toContain('Alex');
  });

  it('Share title names the clicked item', async () => {
    const api = {
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    for (const [name, rel, kind] of [
      ['Lecture 2', 'Labs/Lecture 2.md', 'file'], ['photo.png', 'Labs/photo.png', 'file'], ['Labs', 'Labs', 'folder'],
    ] as const) {
      const modal = new ShareModal({} as App, api, folderTarget(name, rel, kind));
      modal.open();
      await flush();
      expect((modal.titleEl as unknown as FakeEl).textContent).toBe(`Share “${name}”`);
    }
  });

  it('opening Share does not split', async () => {
    const api = {
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const shareItem = vi.fn(async () => NESTED_ID);
    const modal = new ShareModal({} as App, api, folderTarget('Labs', 'Labs'), 0, () => true, () => undefined, null, shareItem);
    modal.open();
    await flush();
    expect(shareItem).not.toHaveBeenCalled();
    expect(api.people).toHaveBeenCalledExactlyOnceWith(VAULT_ID);
  });

  it('first invite on a sub-item splits once then invites', async () => {
    const api = {
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const shareItem = vi.fn(async () => NESTED_ID);
    const modal = new ShareModal({} as App, api, folderTarget('Labs', 'Labs'), 0, () => true, () => undefined, null, shareItem);
    modal.open();
    await flush();
    const invite = async (address: string) => {
      const email = elementWithClass(modal, 'akashic-share-email') as InputEl;
      email.value = address;
      email.input();
      buttonWithText(modal, 'Invite').click();
      await flush();
    };
    await invite('sam@example.com');
    expect(shareItem).toHaveBeenLastCalledWith(
      { rootId: VAULT_ID, rel: 'Labs', name: 'Labs', kind: 'folder' },
      { email: 'sam@example.com', role: 'editor', withRoots: [] },
    );
    expect(api.people).toHaveBeenLastCalledWith(NESTED_ID);
    await invite('kim@example.com');
    expect(shareItem).toHaveBeenLastCalledWith(
      { rootId: NESTED_ID, rel: '', name: 'Labs', kind: 'folder' },
      { email: 'kim@example.com', role: 'editor', withRoots: [] },
    );
  });

  it('a failed first invite keeps targeting the sub-item so a retry replays the same split', async () => {
    const api = {
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const shareItem = vi.fn<ShareItemFn>()
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue(NESTED_ID);
    const modal = new ShareModal({} as App, api, folderTarget('Labs', 'Labs'), 0, () => true, () => undefined, null, shareItem);
    modal.open();
    await flush();
    const email = elementWithClass(modal, 'akashic-share-email') as InputEl;
    email.value = 'sam@example.com';
    email.input();
    buttonWithText(modal, 'Invite').click();
    await flush();
    expect(textOf(modal)).toContain('The sharing change could not be saved. Try again.');
    buttonWithText(modal, 'Invite').click();
    await flush();
    expect(shareItem.mock.calls.map(([item]) => [item.rootId, item.rel])).toEqual([[VAULT_ID, 'Labs'], [VAULT_ID, 'Labs']]);
  });

  it('inherited person offers only higher roles and no Remove', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com', inherited: true };
    const kim = { userId: '4'.repeat(32), displayName: 'Kim', role: 'manager' as const, email: 'kim@example.com', inherited: true };
    const lee = { userId: '5'.repeat(32), displayName: 'Lee', role: 'editor' as const, email: 'lee@example.com', inherited: false };
    const api = {
      people: vi.fn(async () => ({ people: [sam, kim, lee], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(async () => undefined), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Labs'));
    modal.open();
    await flush();
    const roleButton = (name: string) => descendants(rowWithText(modal, name))
      .find((element) => hasClass(element, 'akashic-share-role'));
    const lock = (name: string) => descendants(rowWithText(modal, name))
      .find((element) => hasClass(element, 'akashic-share-lock'));
    expect(lock('Sam')?.attributes['aria-label']).toBe('Access from a folder above');
    expect(lock('Sam')?.textContent).toBe('');
    expect(lock('Lee')).toBeUndefined();
    roleButton('Sam')?.click();
    expect(shownMenu().items.map(({ title }) => title)).toEqual(['Manager']);
    menuItem('Manager').callback?.();
    await flush();
    expect(api.setRole).toHaveBeenCalledExactlyOnceWith(VAULT_ID, sam.userId, 'manager');
    // Already at the top: nothing to offer, so no menu at all.
    expect(roleButton('Kim')).toBeUndefined();
    expect(rowWithText(modal, 'Kim').textContent).toContain('Manager');
    // A direct person keeps the full menu with Remove.
    roleButton('Lee')?.click();
    expect(shownMenu().items.map(({ title }) => title)).toEqual(['Viewer', 'Editor', 'Manager', 'Remove access']);
  });

  it('a raised person offers roles from the folder floor; the floor removes the raise', async () => {
    const lee = { userId: '5'.repeat(32), displayName: 'Lee', role: 'editor' as const, email: 'lee@example.com',
      inherited: false, inheritedRole: 'viewer' as const };
    const api = {
      people: vi.fn(async () => ({ people: [lee], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(async () => undefined),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Labs'));
    modal.open();
    await flush();
    const row = rowWithText(modal, 'Lee');
    expect(descendants(row).find((element) => hasClass(element, 'akashic-share-lock'))?.attributes['aria-label'])
      .toBe('Access from a folder above');
    descendants(row).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    expect(shownMenu().items.map(({ title }) => title)).toEqual(['Viewer', 'Editor', 'Manager']);
    menuItem('Viewer').callback?.();
    await flush();
    expect(api.removePerson).toHaveBeenCalledExactlyOnceWith(VAULT_ID, lee.userId);
    expect(api.setRole).not.toHaveBeenCalled();
    expect(noticeMessages()).toEqual(['Lee is now a viewer.']);
  });

  it('role_inherited shows the folder-above message and reloads', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com', inherited: false };
    const api = {
      people: vi.fn(async () => ({ people: [sam], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), removePerson: vi.fn(),
      setRole: vi.fn(async () => { throw new SyncApiError('role_inherited', 'inherited'); }),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Research'));
    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam')).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    menuItem('Viewer').callback?.();
    await flush();
    expect(api.people).toHaveBeenCalledTimes(2);
    expect(elementWithClass(modal, 'akashic-error').textContent).toBe(ROLE_INHERITED_MESSAGE);
  });

  it('a folder raised to the note role makes the person inherited', async () => {
    const ana = { userId: '6'.repeat(32), displayName: 'Ana', role: 'editor' as const, email: 'ana@example.com',
      inherited: true, inheritedRole: 'editor' as const };
    const api = {
      people: vi.fn(async () => ({ people: [ana], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Labs'));
    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Ana')).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    expect(shownMenu().items.map(({ title }) => title)).toEqual(['Manager']);
  });

  it('before the split everyone listed is inherited and the folder above keeps its invitations', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com', inherited: false };
    const api = {
      people: vi.fn(async () => ({
        people: [sam],
        invitations: [{ id: '6'.repeat(32), email: 'wait@example.com', role: 'viewer' as const, status: 'waiting' as const, createdAt: '' }],
      })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Labs', 'Labs'));
    modal.open();
    await flush();
    expect(descendants(rowWithText(modal, 'Sam')).some((element) => hasClass(element, 'akashic-share-lock'))).toBe(true);
    expect(textOf(modal)).not.toContain('wait@example.com');
  });

  it('checks the modal account generation again before changing a role after a split', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor', email: null, inherited: false };
    const api = {
      people: vi.fn(async () => ({ people: [sam], invitations: [] })),
      setRole: vi.fn(),
    } as unknown as ShareApiStub;
    const pending = deferred<string>();
    const split = vi.fn(() => pending.promise);
    let current = true;
    const modal = new ShareModal(
      {} as App, api, folderTarget('Labs', 'Labs'), 0, () => current, () => undefined, null, undefined, split,
    );
    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam')).find((element) => hasClass(element, 'akashic-share-role'))!.click();
    menuItem('Manager').callback?.();
    expect(split).toHaveBeenCalledOnce();
    current = false;
    pending.resolve(NESTED_ID);
    await flush();
    expect(api.setRole).not.toHaveBeenCalled();
  });

  it('raising a pre-split inherited person splits first, then sets the role on the nested root', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com', inherited: false };
    const api = {
      people: vi.fn(async () => ({ people: [sam], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(async () => undefined), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const shareItem = vi.fn(async () => NESTED_ID);
    const splitItem = vi.fn(async () => NESTED_ID);
    const modal = new ShareModal(
      {} as App, api, folderTarget('Labs', 'Labs'), 0, () => true, () => undefined, null, shareItem, splitItem,
    );
    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam')).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    expect(shownMenu().items.map(({ title }) => title)).toEqual(['Manager']);
    menuItem('Manager').callback?.();
    await flush();
    expect(splitItem).toHaveBeenCalledExactlyOnceWith({ rootId: VAULT_ID, rel: 'Labs', name: 'Labs', kind: 'folder' });
    expect(api.setRole).toHaveBeenCalledExactlyOnceWith(NESTED_ID, sam.userId, 'manager');
    expect(api.setRole).not.toHaveBeenCalledWith(VAULT_ID, expect.anything(), expect.anything());
    expect(api.people).toHaveBeenLastCalledWith(NESTED_ID);
    // Now targeting the nested root: a further invite does not split again.
    const email = elementWithClass(modal, 'akashic-share-email') as InputEl;
    email.value = 'kim@example.com';
    email.input();
    buttonWithText(modal, 'Invite').click();
    await flush();
    expect(shareItem).toHaveBeenLastCalledWith(
      { rootId: NESTED_ID, rel: '', name: 'Labs', kind: 'folder' }, expect.anything(),
    );
    expect(splitItem).toHaveBeenCalledTimes(1);
  });

  it('a busy-capped split shows no inline error', async () => {
    const api = {
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const shareItem = vi.fn<ShareItemFn>().mockRejectedValue(new SplitBusyError());
    const modal = new ShareModal({} as App, api, folderTarget('Labs', 'Labs'), 0, () => true, () => undefined, null, shareItem);
    modal.open();
    await flush();
    const email = elementWithClass(modal, 'akashic-share-email') as InputEl;
    email.value = 'sam@example.com';
    email.input();
    buttonWithText(modal, 'Invite').click();
    await flush();
    expect(textOf(modal)).not.toContain('could not be saved');
    expect(elementWithClass(modal, 'akashic-error').textContent).toBe('');
  });

  it('renders people with access in the compact layout', async () => {
    const declined = {
      id: '4'.repeat(32), email: 'declined@example.com', role: 'viewer' as const, status: 'declined' as const,
      createdAt: '2026-12-05T00:00:00Z',
    };
    const waiting = {
      id: '5'.repeat(32), email: 'waiting@example.com', role: 'editor' as const, status: 'waiting' as const,
      createdAt: '2026-12-05T00:00:00Z',
    };
    const samId = '3'.repeat(32);
    const api = {
      people: vi.fn(async () => ({
        people: [
          { userId: samId, displayName: 'Sam', role: 'manager' as const, email: 'sam@example.com' },
          { userId: USER_ID, displayName: 'alex', role: 'owner' as const, email: 'alex@example.com' },
        ],
        invitations: [declined, waiting],
      })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal(
      {} as App, api, folderTarget('Research'), 0, () => true, () => undefined, USER_ID,
    );

    modal.open();
    await flush();

    expect((modal.titleEl as unknown as FakeEl).textContent).toBe('Share “Research”');
    expect(elementWithClass(modal, 'akashic-share-email').placeholder).toBe('Add people by email');
    expect(elementWithClass(modal, 'akashic-share-invite-role').textContent).toBe('Editor');
    expect(textOf(modal)).toContain('People with access');
    expect(elementsWithClass(modal, 'akashic-share-row').map((row) => row.textContent)).toEqual([
      'A alex (you) alex@example.com Owner',
      'S Sam sam@example.com Manager',
      'waiting@example.com Pending Editor',
    ]);
    const ownerRow = rowWithText(modal, 'alex@example.com');
    expect(descendants(ownerRow).filter((element) => hasClass(element, 'akashic-share-role'))).toHaveLength(0);
    expect(rowWithText(modal, 'Sam').textContent).not.toContain('(you)');
    expect(textOf(modal)).not.toContain('declined@example.com');
    const done = buttonWithText(modal, 'Done');
    expect(done.cls.split(' ')).toContain('mod-cta');
    done.click();
    expect((modal as unknown as { opened: boolean }).opened).toBe(false);
  });

  it('marks the modal frame so it can fit the content', async () => {
    const api = {
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Research'));

    modal.open();
    await flush();

    const frame = modal.modalEl as unknown as FakeEl;
    expect(frame.cls.split(' ')).toContain('akashic-share-modal');
  });

  it('declined invitations are collapsed under a count', async () => {
    const invitations = [
      {
        id: '3'.repeat(32), email: 'first@example.com', role: 'viewer' as const, status: 'declined' as const,
        createdAt: '2026-12-05T00:00:00Z',
      },
      {
        id: '4'.repeat(32), email: 'second@example.com', role: 'editor' as const, status: 'declined' as const,
        createdAt: '2026-12-05T00:00:00Z',
      },
    ];
    const api = {
      people: vi.fn(async () => ({ people: [], invitations })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Research'));

    modal.open();
    await flush();
    const collapsed = buttonWithText(modal, 'Declined · 2');
    expect(collapsed.attributes['aria-expanded']).toBe('false');
    expect(textOf(modal)).not.toContain('first@example.com');
    expect(textOf(modal)).not.toContain('second@example.com');

    collapsed.click();

    expect(buttonWithText(modal, 'Declined · 2').attributes['aria-expanded']).toBe('true');
    expect(elementsWithClass(modal, 'akashic-share-declined-row').map((row) => row.textContent)).toEqual([
      'first@example.com Declined · Viewer',
      'second@example.com Declined · Editor',
    ]);

    modal.close();
    modal.open();
    await flush();
    expect(buttonWithText(modal, 'Declined · 2').attributes['aria-expanded']).toBe('false');
    expect(textOf(modal)).not.toContain('first@example.com');
  });

  it('invite uses the chosen role and notifies', async () => {
    const api = {
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(async () => ({})),
      withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Research'));

    modal.open();
    await flush();
    elementWithClass(modal, 'akashic-share-invite-role').click();
    expect(shownMenu().items.map((item) => item.title)).toEqual(['Viewer', 'Editor', 'Manager']);
    expect(menuItem('Editor').checked).toBe(true);
    menuItem('Manager').callback?.();
    const email = elementWithClass(modal, 'akashic-share-email') as InputEl;
    email.value = ' friend@example.com ';
    email.input();
    buttonWithText(modal, 'Invite').click();
    await flush();

    expect(api.invite).toHaveBeenCalledExactlyOnceWith(VAULT_ID, 'friend@example.com', 'manager', []);
    expect(noticeMessages()).toEqual(['Invitation sent.']);
    expect((elementWithClass(modal, 'akashic-share-email') as InputEl).value).toBe('');
  });

  it("a person's role menu changes the role and notifies", async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com' };
    const api = {
      people: vi.fn(async () => ({ people: [sam], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(),
      setRole: vi.fn(async () => undefined), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const changed = vi.fn();
    const modal = new ShareModal({} as App, api, folderTarget('Research'), 6, () => true, changed);

    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam')).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    expect(shownMenu().items.map(({ title, checked }) => [title, checked])).toEqual([
      ['Viewer', false], ['Editor', true], ['Manager', false], ['Remove access', false],
    ]);
    expect(menuItem('Remove access').warning).toBe(true);
    menuItem('Viewer').callback?.();
    await flush();

    expect(api.setRole).toHaveBeenCalledExactlyOnceWith(VAULT_ID, sam.userId, 'viewer');
    expect(changed).toHaveBeenCalledExactlyOnceWith(VAULT_ID, 6);
    expect(noticeMessages()).toEqual(['Sam is now a viewer.']);
  });

  it('sends an explicit role choice after a successful change refresh fails', async () => {
    const sam = {
      userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com',
    };
    const initial = { people: [sam], invitations: [] };
    const api = {
      people: vi.fn()
        .mockResolvedValueOnce(initial)
        .mockRejectedValueOnce(new Error('refresh failed'))
        .mockResolvedValueOnce(initial),
      invite: vi.fn(), withdrawInvitation: vi.fn(),
      setRole: vi.fn(async () => undefined), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Research'));

    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam'))
      .find((element) => hasClass(element, 'akashic-share-role'))?.click();
    menuItem('Manager').callback?.();
    await flush();

    expect(api.setRole).toHaveBeenNthCalledWith(1, VAULT_ID, sam.userId, 'manager');
    expect(api.people).toHaveBeenCalledTimes(2);
    expect(rowWithText(modal, 'Sam').textContent).toContain('Editor');

    descendants(rowWithText(modal, 'Sam'))
      .find((element) => hasClass(element, 'akashic-share-role'))?.click();
    menuItem('Editor').callback?.();
    await flush();

    expect(api.setRole).toHaveBeenNthCalledWith(2, VAULT_ID, sam.userId, 'editor');
  });

  it('Remove access removes and notifies', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com' };
    let people = [sam];
    const api = {
      people: vi.fn(async () => ({ people, invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(),
      removePerson: vi.fn(async () => { people = []; }),
    } as unknown as ShareApiStub;
    const changed = vi.fn();
    const modal = new ShareModal({} as App, api, folderTarget('Research'), 7, () => true, changed);

    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam')).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    menuItem('Remove access').callback?.();
    await flush();

    expect(api.removePerson).toHaveBeenCalledExactlyOnceWith(VAULT_ID, sam.userId);
    expect(changed).toHaveBeenCalledExactlyOnceWith(VAULT_ID, 7);
    expect(noticeMessages()).toEqual(['Removed Sam.']);
    expect(textOf(modal)).not.toContain('sam@example.com');
  });

  it('a pending row only offers Withdraw invitation', async () => {
    const waiting = {
      id: '3'.repeat(32), email: 'waiting@example.com', role: 'editor' as const, status: 'waiting' as const,
      createdAt: '2026-12-05T00:00:00Z',
    };
    let invitations = [waiting];
    const api = {
      people: vi.fn(async () => ({ people: [], invitations })),
      invite: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
      withdrawInvitation: vi.fn(async () => { invitations = []; }),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Research'));

    modal.open();
    await flush();
    descendants(rowWithText(modal, waiting.email)).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    expect(shownMenu().items.map((item) => item.title)).toEqual(['Withdraw invitation']);
    expect(menuItem('Withdraw invitation').warning).toBe(true);
    menuItem('Withdraw invitation').callback?.();
    await flush();

    expect(api.withdrawInvitation).toHaveBeenCalledExactlyOnceWith(VAULT_ID, waiting.id);
    expect(noticeMessages()).toEqual(['Invitation withdrawn.']);
    expect(textOf(modal)).not.toContain(waiting.email);
  });

  it('disables every control while a change and its refresh run', async () => {
    const remove = deferred<void>();
    const reload = deferred<PeopleViewStub>();
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com' };
    const initial = {
      people: [sam],
      invitations: [{
        id: '4'.repeat(32), email: 'declined@example.com', role: 'viewer' as const, status: 'declined' as const,
        createdAt: '2026-12-05T00:00:00Z',
      }],
    };
    const people = vi.fn().mockResolvedValueOnce(initial).mockImplementationOnce(() => reload.promise);
    const api = {
      people, invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(),
      removePerson: vi.fn(() => remove.promise),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Research'));

    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam')).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    menuItem('Remove access').callback?.();
    await flush();

    expect(controlsOf(modal).length).toBeGreaterThan(0);
    expect(controlsOf(modal).every((control) => control.disabled)).toBe(true);
    expect(textOf(modal)).not.toContain('Saving…');

    remove.resolve();
    await flush();
    expect(people).toHaveBeenCalledTimes(2);
    expect(controlsOf(modal).every((control) => control.disabled)).toBe(true);

    reload.resolve({ people: [], invitations: [] });
    await flush();
    expect(controlsOf(modal).every((control) => !control.disabled)).toBe(true);
    expect(noticeMessages()).toEqual(['Removed Sam.']);
  });

  it('a refused change shows the inline error and keeps the list', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com' };
    const api = {
      people: vi.fn(async () => ({ people: [sam], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), removePerson: vi.fn(),
      setRole: vi.fn(async () => { throw new Error('refused'); }),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, folderTarget('Research'));

    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam')).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    menuItem('Manager').callback?.();
    await flush();

    expect(api.setRole).toHaveBeenCalledExactlyOnceWith(VAULT_ID, sam.userId, 'manager');
    expect(api.people).toHaveBeenCalledTimes(2);
    expect(elementWithClass(modal, 'akashic-error').textContent)
      .toBe('The sharing change could not be saved. Try again.');
    expect(rowWithText(modal, 'Sam').textContent).toContain('Editor');
    expect(noticeMessages()).toEqual([]);
  });

  it('stale role-menu click does nothing', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com' };
    const api = {
      people: vi.fn(async () => ({ people: [sam], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    let contextCurrent = true;
    const modal = new ShareModal(
      {} as App, api, folderTarget('Research'), 2, () => contextCurrent,
    );

    modal.open();
    await flush();
    descendants(rowWithText(modal, 'Sam')).find((element) => hasClass(element, 'akashic-share-role'))?.click();
    const manager = menuItem('Manager');
    contextCurrent = false;
    manager.callback?.();
    await flush();

    expect(api.setRole).not.toHaveBeenCalled();
    expect(api.people).toHaveBeenCalledTimes(1);

    contextCurrent = true;
    modal.close();
    manager.callback?.();
    await flush();
    expect(api.setRole).not.toHaveBeenCalled();
  });

  it('registers Share this vault only for owner and manager bindings', async () => {
    const { plugin } = setupPlugin();
    await plugin.onload();
    const command = (plugin as unknown as {
      commands: Array<{ id: string; name: string; checkCallback?: (checking: boolean) => boolean | void }>;
    }).commands.find(({ id }) => id === 'share-this-vault')!;
    const binding: Binding = {
      serviceUrl: BASE, vaultId: VAULT_ID, vaultName: 'Research', userId: USER_ID, boundAt: 1,
    };
    const setRole = (role: Binding['role']) => {
      Object.assign(plugin as unknown as Record<string, unknown>, {
        syncBinding: { ...binding, ...(role === undefined ? {} : { role }) },
      });
    };

    expect(command.name).toBe('Share this vault…');
    setRole(undefined);
    expect(command.checkCallback?.(true)).toBe(true);
    setRole('manager');
    expect(command.checkCallback?.(true)).toBe(true);
    setRole('editor');
    expect(command.checkCallback?.(true)).toBe(false);
    setRole('viewer');
    expect(command.checkCallback?.(true)).toBe(false);
    plugin.onunload();
  });

  it('gives a viewer read-only version history and trash (spec §4.1), without their restore actions', async () => {
    const { plugin, workspaceHandlers, setActiveFile } = setupPlugin();
    await plugin.onload();
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue({
      kind: 'signed_in',
      user: { id: USER_ID, email: 'alex@example.com', display_name: 'Alex', role: 'member' },
      deviceSessionId: '3'.repeat(32),
      deviceName: 'Linux desktop',
    });
    const path = 'tracked.pdf';
    (plugin as unknown as { syncNoteIdsByPath: Map<string, string> }).syncNoteIdsByPath
      .set(path, '3'.repeat(32));
    (plugin as unknown as { syncFilePaths: Set<string> }).syncFilePaths.add(path);
    setActiveFile({ path });
    const binding: Binding = {
      serviceUrl: BASE, vaultId: VAULT_ID, vaultName: 'Research', userId: USER_ID, boundAt: 1,
      role: 'viewer', ownerName: 'Owner',
    };
    Object.assign(plugin as unknown as Record<string, unknown>, { syncBinding: binding });
    const root = {
      rootId: VAULT_ID,
      name: 'Research',
      kind: 'folder' as const,
      role: 'viewer' as const,
      ownerName: 'Owner',
      storeName: `test:${VAULT_ID}`,
      path: '',
      state: 'active' as const,
    };
    plugin.syncEngine = {
      rootForPath: () => ({ rootId: VAULT_ID }),
      rootRecord: () => root,
      nodeIdForPath: async () => '3'.repeat(32),
    } as unknown as SyncEngine;
    Object.assign(plugin as unknown as Record<string, unknown>, {
      syncEngineGeneration: (plugin as unknown as { syncGeneration: number }).syncGeneration,
    });
    const titles: string[] = [];
    const menu = {
      addItem: (build: (item: { setTitle(title: string): unknown; setIcon(icon: string): unknown;
        onClick(callback: () => unknown): unknown; setDisabled(disabled: boolean): unknown }) => unknown) => {
        const item = {
          setTitle: (title: string) => { titles.push(title); return item; },
          setIcon: () => item, onClick: () => item, setDisabled: () => item,
        };
        build(item);
      },
    };

    const history = {
      listVersions: vi.fn(async () => ({ versions: [] })),
      getVersion: vi.fn(),
      restoreVersion: vi.fn(),
      listFileVersions: vi.fn(async () => ({ versions: [{
        id: '4'.repeat(32), created_at: '2026-12-03T03:00:00Z', reason: 'upload' as const, size: 10,
        sha256: 'a'.repeat(64), device_name: 'iPad', author_display_name: 'Alex',
      }] })),
      restoreFileVersion: vi.fn(),
      listVaults: vi.fn(async () => ({ vaults: [{ id: VAULT_ID, name: 'Research', role: 'viewer' as const,
        ownerName: 'Owner' }] })),
      listTrash: vi.fn(async () => ({ entries: [{
        node_id: '5'.repeat(32), name: 'Deleted.md', kind: 'note' as const, original_parent_id: null,
        deleted_at: '2026-12-01T00:00:00Z', purge_after: '2026-12-31T00:00:00Z',
      }] })),
      applyOps: vi.fn(),
      emptyTrash: vi.fn(),
    };
    const apiHost = plugin as unknown as { createSyncApi(): typeof history };
    vi.spyOn(apiHost, 'createSyncApi').mockReturnValue(history);
    const opened: Modal[] = [];
    const originalOpen = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      opened.push(this);
      originalOpen.call(this);
    });

    workspaceHandlers.get('file-menu')?.(menu, { path }, 'file-explorer');
    expect(titles).toContain('Version history');
    const commands = (plugin as unknown as {
      commands: Array<{ id: string; checkCallback?: (checking: boolean) => boolean | void }>;
    }).commands;
    const showHistory = commands.find(({ id }) => id === 'show-version-history')!;
    const openTrash = commands.find(({ id }) => id === 'open-trash')!;
    expect(showHistory.checkCallback?.(true)).toBe(true);
    expect(openTrash.checkCallback?.(true)).toBe(true);

    showHistory.checkCallback?.(false);
    openTrash.checkCallback?.(false);
    await flush();
    const contents = opened.map((modal) => modal.contentEl as unknown as FakeEl);
    const historyModal = contents.find((content) => content.settings.some((row) => row.nameEl.text.includes('iPad')));
    const trashModal = contents.find((content) => content.settings.some((row) => row.nameEl.text === 'Deleted.md'));
    expect(history.listFileVersions).toHaveBeenCalledExactlyOnceWith('3'.repeat(32));
    expect(historyModal?.settings[0]?.nameEl.text).toContain('iPad');
    expect(historyModal?.settings[0]?.controls).toHaveLength(0);
    expect(trashModal?.settings.find((row) => row.nameEl.text === 'Deleted.md')?.controls).toHaveLength(0);
    expect(trashModal?.settings.some((row) => row.nameEl.text === 'Empty trash')).toBe(false);

    binding.role = 'editor';
    Object.assign(root, { role: 'editor' as const });
    titles.length = 0;
    workspaceHandlers.get('file-menu')?.(menu, { path }, 'file-explorer');
    expect(titles).toContain('Version history');
    showHistory.checkCallback?.(false);
    await flush();
    const editorHistory = opened.at(-1)!.contentEl as unknown as FakeEl;
    expect((editorHistory.settings[0]?.controls[0] as unknown as { label: string }).label).toBe('Restore');
    plugin.syncEngine = null;
    plugin.onunload();
  });

  it('resets invitations and immediately checks the new service after a service switch', async () => {
    const { plugin } = setupPlugin();
    await plugin.onload();
    const state = {
      kind: 'signed_in' as const,
      user: { id: USER_ID, email: 'alex@example.com', display_name: 'Alex', role: 'member' as const },
      deviceSessionId: '3'.repeat(32), deviceName: 'Linux desktop',
    };
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue(state);
    vi.spyOn(plugin.sessions, 'configure').mockImplementation(() => undefined);
    Object.assign(plugin as unknown as Record<string, unknown>, { workspaceReady: true });
    const oldInvitation: Invitation = {
      id: '4'.repeat(32), vaultId: '5'.repeat(32), vaultName: 'Old service vault',
      fromName: 'Old owner', role: 'editor', createdAt: '2026-12-05T00:00:00Z', companions: [],
    };
    const newInvitation: Invitation = {
      ...oldInvitation, vaultName: 'New service vault', fromName: 'New owner',
    };
    const newResponse = deferred<{ invitations: Invitation[] }>();
    const services: string[] = [];
    const myInvitations = vi.fn(() => {
      services.push(plugin.settings.serviceUrl);
      return plugin.settings.serviceUrl === BASE
        ? Promise.resolve({ invitations: [oldInvitation] })
        : newResponse.promise;
    });
    const apiHost = plugin as unknown as { createSyncApi(): Pick<SyncApi, 'myInvitations'> };
    vi.spyOn(apiHost, 'createSyncApi').mockImplementation(() => ({ myInvitations }));

    await plugin.checkInvitations();
    expect(plugin.getInvitations()).toEqual([oldInvitation]);
    (Notice as unknown as { messages: string[] }).messages.length = 0;

    await plugin.updateSettings({ serviceUrl: 'https://new-service.example.test/' });

    expect(plugin.getInvitations()).toEqual([]);
    expect(services).toEqual([BASE, 'https://new-service.example.test/']);
    newResponse.resolve({ invitations: [newInvitation] });
    await flush();
    expect(plugin.getInvitations()).toEqual([newInvitation]);
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'New owner wants to share New service vault with you as editor',
    ]);
    plugin.onunload();
  });

  function legacyLeave() {
    const { plugin } = setupPlugin();
    const binding: Binding = {
      serviceUrl: BASE, vaultId: VAULT_ID, vaultName: 'Research', userId: USER_ID, boundAt: 1,
      role: 'viewer', ownerName: 'Owner',
    };
    const leave = vi.fn(async () => undefined);
    const postLeave = vi.fn<RootActionEngine['postLeave']>(async (_, send) => {
      try { await send(); return 'left'; }
      catch { return 'kept'; }
    });
    const engine = {
      rootRecord: () => ({ rootId: binding.vaultId, name: binding.vaultName, role: binding.role }),
      leaveOnline: () => true, prepareLeave: vi.fn(async () => ({ state: 'ready', count: 0 })),
      finishLeave: vi.fn(), postLeave,
    };
    const actions = new RootActions({
      engine: engine as unknown as RootActionEngine, registry: plugin.syncRegistry,
      api: { leave } as unknown as RootActionsApi, coordinator: new RootActionCoordinator(),
      prompt: createRootActionPrompt(plugin.app),
    });
    Object.assign(plugin, { syncBinding: binding, rootActions: actions, rootActionsGeneration: 0 });
    const dialogs: Array<[string, string[]]> = [];
    const open = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      open.call(this);
      const buttons = (this.contentEl as unknown as FakeEl).settings[0]!.controls as unknown as
        Array<{ label: string; handler(): void }>;
      dialogs.push([this.titleEl.textContent!, buttons.map((button) => button.label)]);
      if (buttons.length > 1) buttons[0]!.handler();
    });
    return { plugin, leave, engine, dialogs };
  }

  it('leave confirms, drains and calls the API through the common completion path', async () => {
    const { plugin, leave, engine, dialogs } = legacyLeave();
    await plugin.leaveSharedVault();
    expect(dialogs[0]).toEqual(['Leave ‘Research’?', ['Leave', 'Move back']]);
    expect(engine.prepareLeave).toHaveBeenCalledBefore(leave);
    expect(leave).toHaveBeenCalledExactlyOnceWith(VAULT_ID);
    expect(engine.finishLeave).toHaveBeenCalledExactlyOnceWith(VAULT_ID, true);
  });

  it('reports local Leave cleanup separately after the server mutation succeeds', async () => {
    const { plugin, leave, engine, dialogs } = legacyLeave();
    engine.postLeave.mockImplementationOnce(async (_, send) => {
      await send();
      throw new Error('cleanup interrupted');
    });
    await plugin.leaveSharedVault();
    expect(leave).toHaveBeenCalledExactlyOnceWith(VAULT_ID);
    expect(noticeMessages().at(-1)).toBe(
      'You left Research, but cleanup on this device did not finish. Restart Obsidian to try again.',
    );
    expect(dialogs.flatMap(([, buttons]) => buttons)).not.toContain('Retry');
  });

  it('reports a server Leave failure without starting local cleanup', async () => {
    const { plugin, leave, engine, dialogs } = legacyLeave();
    leave.mockRejectedValueOnce(new Error('store failed'));
    await plugin.leaveSharedVault();
    expect(leave).toHaveBeenCalledExactlyOnceWith(VAULT_ID);
    expect(engine.finishLeave).toHaveBeenCalledExactlyOnceWith(VAULT_ID, false);
    expect(dialogs.at(-1)).toEqual(['Could not leave Research. Try again.', ['Move back', 'Retry']]);
    expect(noticeMessages()).toEqual([]);
  });
});
