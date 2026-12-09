import { afterEach, describe, expect, it, vi } from 'vitest';
import { Platform } from 'obsidian';

import { StatusBar } from '../src/ui/statusBar';
import type { AkashicUiStateReader } from '../src/ui/uiState';
import { FakeEl } from './stubs/obsidian';

function state(): AkashicUiStateReader {
  return {
    generation: 1,
    account: {
      kind: 'signed-in', userId: '1'.repeat(32), displayName: 'Alex', deviceName: 'Desktop',
    },
    connection: { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' },
    roots: [],
    transfers: [],
    overall: { state: 'syncing', done: 45, total: 100 },
    invitations: [],
    storage: null,
    peopleFor: async () => [],
    rootIdForPath: () => null,
    isLocalItem: () => false,
    subscribe: () => () => undefined,
  };
}

afterEach(() => {
  Platform.isMobile = false;
});

describe('desktop status bar', () => {
  it('status bar absent on mobile', () => {
    Platform.isMobile = true;
    const addStatusBarItem = vi.fn(() => new FakeEl());

    const status = new StatusBar({ addStatusBarItem } as never, state(), vi.fn());

    expect(addStatusBarItem).not.toHaveBeenCalled();
    status.dispose();
  });

  it('status bar click opens the panel', () => {
    const item = new FakeEl();
    const addStatusBarItem = vi.fn(() => item);
    const openPanel = vi.fn();

    const status = new StatusBar({ addStatusBarItem } as never, state(), openPanel);

    expect(addStatusBarItem).toHaveBeenCalledOnce();
    expect(item.textContent).toBe('Syncing · 45%');
    item.click();
    expect(openPanel).toHaveBeenCalledOnce();
    status.dispose();
  });
});
