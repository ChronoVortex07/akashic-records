// @vitest-environment happy-dom

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';

import { AkashicPanel, type AkashicPanelHost } from '../src/ui/AkashicPanel';
import { ShareModal } from '../src/ui/ShareModal';
import type { AkashicUiStateReader } from '../src/ui/uiState';
import { flush } from './helpers';

type CreateOptions = { cls?: string; text?: string; href?: string };

beforeAll(() => {
  Object.assign(HTMLElement.prototype as unknown as Record<string, unknown>, {
    createDiv(this: HTMLElement, options: CreateOptions = {}) {
      return createChild(this, 'div', options);
    },
    createSpan(this: HTMLElement, options: CreateOptions = {}) {
      return createChild(this, 'span', options);
    },
    createEl(this: HTMLElement, tag: string, options: CreateOptions = {}) {
      return createChild(this, tag, options);
    },
    addClass(this: HTMLElement, className: string) {
      this.classList.add(className);
    },
    removeClass(this: HTMLElement, className: string) {
      this.classList.remove(className);
    },
    toggleClass(this: HTMLElement, className: string, enabled: boolean) {
      this.classList.toggle(className, enabled);
    },
    empty(this: HTMLElement) {
      this.replaceChildren();
    },
    setText(this: HTMLElement, value: string) {
      this.textContent = value;
    },
  });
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
        ownerName: 'Alex', path: 'Physics', state: 'live',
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
      signIn: vi.fn(), openSignInCodeModal: vi.fn(), openSettings: vi.fn(),
      pauseTransfers: vi.fn(), resumeTransfers: vi.fn(), acceptInvitation: vi.fn(),
      declineInvitation: vi.fn(), checkInvitations: vi.fn(), activeFilePath: () => null,
      openShareModalForRoot: vi.fn(), changePersonRole: vi.fn(), removePerson: vi.fn(),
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
    expect(collapsedToggle).not.toBe(openToggle);
    expect(document.activeElement).toBe(collapsedToggle);

    collapsedToggle.click();
    const reopenedToggle = sectionToggle(root, 'Transfers');
    expect(reopenedToggle).not.toBe(collapsedToggle);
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
      'a'.repeat(32),
      'Physics',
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

function createChild(parent: HTMLElement, tag: string, options: CreateOptions): HTMLElement {
  const child = document.createElement(tag);
  if (options.cls !== undefined) child.className = options.cls;
  if (options.text !== undefined) child.textContent = options.text;
  if (options.href !== undefined) child.setAttribute('href', options.href);
  parent.append(child);
  return child;
}

function realDomOwner<T extends object>(owner: T): T & { __obsidianTestRealDom: true } {
  return Object.assign(owner, { __obsidianTestRealDom: true as const });
}

function sectionToggle(root: HTMLElement, title: string): HTMLButtonElement {
  const toggle = [...root.querySelectorAll<HTMLButtonElement>('.akashic-panel-section-toggle')]
    .find((candidate) => candidate.textContent?.includes(title));
  if (toggle === undefined) throw new Error(`Missing ${title} section toggle`);
  return toggle;
}

function declinedToggle(root: HTMLElement): HTMLButtonElement {
  const toggle = root.querySelector<HTMLButtonElement>('.akashic-share-declined-toggle');
  if (toggle === null) throw new Error('Missing Declined toggle');
  return toggle;
}
