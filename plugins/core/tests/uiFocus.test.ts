// @vitest-environment happy-dom

import { InvitationActions } from '../src/sync/invitationActions';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';

import { AkashicPanel, type AkashicPanelHost } from '../src/ui/AkashicPanel';
import { ShareModal } from '../src/ui/ShareModal';
import type { AkashicUiStateReader } from '../src/ui/uiState';
import { flush } from './helpers';
import { installObsidianDomShim, realDomOwner, sectionToggle } from './realDom';

beforeAll(() => {
  installObsidianDomShim();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('rebuilt UI toggle focus', () => {
  it('keeps focus on a panel section toggle after collapse and expand', async () => {
    const state: AkashicUiStateReader = {
      generation: 1,
      account: {
        kind: 'signed-in', userId: '1'.repeat(32), displayName: 'Alex', deviceName: 'iPad',
      },
      connection: { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' },
      roots: [{
        rootId: 'a'.repeat(32), name: 'Physics', kind: 'folder', role: 'owner',
        ownerName: 'Alex', path: 'Physics', state: 'live', notUploaded: 0,
      }],
      transfers: [],
      overall: { state: 'synced', done: 0, total: 0 },
      invitations: [],
      storage: null,
      peopleFor: async () => [],
      rootIdForPath: () => null,
      isLocalItem: () => false,
      subscribe: () => () => undefined,
    };
    const app = realDomOwner({
      loadLocalStorage: () => null,
      saveLocalStorage: vi.fn(),
    });
    const host: AkashicPanelHost = {
      app: app as unknown as App,
      settings: { serviceUrl: 'https://api.example.test', deviceName: 'iPad' },
      uiState: state,
      watchInvitations: () => () => undefined,
      signIn: vi.fn(), openSignInCodeModal: vi.fn(), openSettings: vi.fn(),
      pauseTransfers: vi.fn(), resumeTransfers: vi.fn(), invitationActions: new InvitationActions({
        accept: vi.fn(), decline: vi.fn(), refresh: vi.fn(), generation: () => 1, notice: vi.fn(),
      }),
      activeFilePath: () => null,
      openShareTarget: vi.fn(), changePersonRole: vi.fn(), removePerson: vi.fn(),
      openDevicesModal: vi.fn(), signOut: vi.fn(), listRoots: vi.fn(), addRoots: vi.fn(),
      autoAdd: vi.fn(), setAutoAdd: vi.fn(), listDeletedRoots: vi.fn(),
      restoreDeletedRoot: vi.fn(), pendingSetup: () => null, resumeSyncSetup: vi.fn(),
      cancelSyncSetup: vi.fn(),
    } as unknown as AkashicPanelHost;
    const panel = new AkashicPanel(realDomOwner({}) as never, host);
    const root = panel.contentEl as unknown as HTMLElement;
    document.body.append(root);
    await panel.onOpen();

    const openToggle = sectionToggle(root, 'Transfers');
    openToggle.focus();
    openToggle.click();

    const collapsedToggle = sectionToggle(root, 'Transfers');
    expect(collapsedToggle).toBe(openToggle);
    expect(collapsedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(collapsedToggle);

    collapsedToggle.click();
    const reopenedToggle = sectionToggle(root, 'Transfers');
    expect(reopenedToggle).toBe(openToggle);
    expect(reopenedToggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(reopenedToggle);
  });

  it('keeps focus on the Share Declined toggle after expand and collapse', async () => {
    const api = {
      people: vi.fn(async () => ({
        people: [],
        invitations: [{
          id: 'b'.repeat(32), email: 'declined@example.com', role: 'viewer' as const,
          status: 'declined' as const, createdAt: '2026-12-05T00:00:00Z',
        }],
      })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    };
    const modal = new ShareModal(
      realDomOwner({}) as unknown as App,
      api as never,
      { rootId: 'a'.repeat(32), rel: '', name: 'Physics', kind: 'folder' },
    );
    const root = modal.contentEl as unknown as HTMLElement;
    document.body.append(root);
    modal.open();
    await flush();

    const collapsedToggle = declinedToggle(root);
    collapsedToggle.focus();
    collapsedToggle.click();

    const expandedToggle = declinedToggle(root);
    expect(expandedToggle).not.toBe(collapsedToggle);
    expect(document.activeElement).toBe(expandedToggle);

    expandedToggle.click();
    const recollapsedToggle = declinedToggle(root);
    expect(recollapsedToggle).not.toBe(expandedToggle);
    expect(document.activeElement).toBe(recollapsedToggle);
  });
});

function declinedToggle(root: HTMLElement): HTMLButtonElement {
  const toggle = root.querySelector<HTMLButtonElement>('.akashic-share-declined-toggle');
  if (toggle === null) throw new Error('Missing Declined toggle');
  return toggle;
}
