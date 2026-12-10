import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { nameKey } from '@akashic-records/sync-shared';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import { strFromU8, unzipSync } from 'fflate';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { backupNotes } from '../src/sync/backup';
import {
  applyBinding,
  inventoryLocalNotes,
  planBinding,
  type BindingPlan,
  type LocalNoteInfo,
} from '../src/sync/binding';
import type { NodeView, OpResult, TreeOp, TreeSnapshot } from '../src/sync/contract';
import { DocManager } from '../src/sync/docs';
import { detectOtherSync } from '../src/sync/otherSync';
import { PathIndex, sanitizeDeviceLabel } from '../src/sync/paths';
import { openLocalStore, type LocalStore } from '../src/sync/store';
import { NOOP_FILE_HOOKS, TreeSync, type TreeApi } from '../src/sync/tree';
import { MemoryVault } from './memoryVault';

const FOLDER_ID = '10101010101010101010101010101010';
const IDENTICAL_ID = '20202020202020202020202020202020';
const DIFFER_ID = '30303030303030303030303030303030';
const REMOTE_ID = '40404040404040404040404040404040';
const FILE_ID = '50505050505050505050505050505050';
const RACE_ID = '60606060606060606060606060606060';

interface EngineFixture {
  adapter: MemoryVault;
  api: MemoryTreeApi;
  docs: DocManager;
  store: LocalStore;
  tree: TreeSync;
}

const servers: TestServer[] = [];
const engines: EngineFixture[] = [];
let databaseSequence = 0;

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.docs.dispose();
  for (const server of servers.splice(0)) await server.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('binding plan', () => {
  it('uses server-compatible path keys and reports all five categories', async () => {
    const sameHash = await sha256('same');
    const serverHash = await sha256('server');
    const snapshot: TreeSnapshot = {
      seq: 7,
      nodes: [
        node(FOLDER_ID, 'Folder', 'folder'),
        node(IDENTICAL_ID, 'Same.md', 'note', sameHash),
        node(DIFFER_ID, 'Different.md', 'note', serverHash),
        node(REMOTE_ID, 'Remote.md', 'note', await sha256('remote')),
        node(FILE_ID, 'image.png', 'file'),
      ],
    };
    const local: LocalNoteInfo[] = [
      { path: 'same.md', sha256: sameHash },
      { path: 'Different.md', sha256: await sha256('local') },
      { path: 'Local.md', sha256: await sha256('only here') },
      { path: 'asset.pdf', sha256: await sha256('asset') },
      { path: 'Bad?.md', sha256: await sha256('bad') },
    ];

    const plan = planBinding(local, snapshot, '.obsidian');

    expect(paths(plan.identical)).toEqual(['same.md']);
    expect(plan.identical[0]?.nodeId).toBe(IDENTICAL_ID);
    expect(paths(plan.differ)).toEqual(['Different.md']);
    expect(paths(plan.localOnly)).toEqual(['Local.md']);
    expect(paths(plan.serverOnly)).toEqual(['Folder', 'Remote.md']);
    expect(paths(plan.notSynced)).toEqual(['Bad?.md']);
    expect(plan.attachments).toBe(2);
  });

  it.each([
    ['case-only', 'Duplicate.md', 'duplicate.md'],
    ['NFC/NFD', 'Caf\u00e9.md', 'Cafe\u0301.md'],
  ])('leaves every member of a %s duplicate identity untouched', async (_label, first, second) => {
    const hash = await sha256('same');
    const server = await makeServer();
    const adapter = new MemoryVault({ [first]: 'same', [second]: 'same' });
    const api = new MemoryTreeApi(server, [node(IDENTICAL_ID, first, 'note', hash)]);
    const engine = await makeEngine(server, adapter, api, 'Phone');
    const plan = planBinding([
      { path: first, sha256: hash },
      { path: second, sha256: hash },
    ], api.snapshot(), adapter.configDir);

    expect(plan.identical).toEqual([]);
    expect(plan.differ).toEqual([]);
    expect(plan.localOnly).toEqual([]);
    expect(plan.serverOnly).toEqual([]);
    expect(plan.notSynced).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: first, reason: 'duplicate-name' }),
      expect.objectContaining({ path: second, reason: 'duplicate-name' }),
      expect.objectContaining({ nodeId: IDENTICAL_ID, reason: 'duplicate-name' }),
    ]));

    adapter.calls.splice(0);
    await collect(applyBinding(plan, {
      tree: engine.tree,
      docs: engine.docs,
      adapter,
      store: engine.store,
      deviceName: 'Phone',
    }));
    expect(adapter.calls).toEqual([]);
    await expect(adapter.readText(first)).resolves.toBe('same');
    await expect(adapter.readText(second)).resolves.toBe('same');
  });

  it('excludes the configured Obsidian directory before inventory reads or hashes files', async () => {
    const adapter = new MemoryVault({
      '.config/plugins/example/README.md': 'plugin documentation',
      'Folder/asset.pdf': 'binary stand-in',
      'Visible.md': 'visible',
    }, '.config');

    const local = await inventoryLocalNotes(adapter);
    const plan = planBinding(local, { seq: 0, nodes: [] }, adapter.configDir);
    const directPlan = planBinding([{
      path: '.config/plugins/example/README.md',
      sha256: await sha256('plugin documentation'),
    }], { seq: 0, nodes: [] }, adapter.configDir);

    expect(paths(plan.localOnly)).toEqual(['Visible.md']);
    expect(plan.attachments).toBe(1);
    expect(paths(directPlan.notSynced)).toEqual(['.config/plugins/example/README.md']);
    expect(plan.reservedLocalPaths).toEqual(expect.arrayContaining([
      'Folder',
      'Folder/asset.pdf',
      'Visible.md',
    ]));
    expect(adapter.calls).not.toContainEqual({
      method: 'readText',
      path: '.config/plugins/example/README.md',
    });
    expect(adapter.calls).not.toContainEqual({
      method: 'readText',
      path: 'Folder/asset.pdf',
    });
  });

  it('plans no uploads when a shared vault is opened from an otherwise empty Obsidian vault', async () => {
    const adapter = new MemoryVault({
      '.obsidian/app.json': '{}',
    });
    const local = await inventoryLocalNotes(adapter);
    const snapshot: TreeSnapshot = {
      seq: 4,
      nodes: [
        node(REMOTE_ID, 'Remote.md', 'note', await sha256('remote')),
        node(FILE_ID, 'image.png', 'file'),
      ],
    };

    const plan = planBinding(local, snapshot, adapter.configDir);

    expect(local).toEqual([]);
    expect(plan.reservedLocalPaths).toEqual([]);
    expect(plan.identical).toEqual([]);
    expect(plan.differ).toEqual([]);
    expect(plan.localOnly).toEqual([]);
    expect(paths(plan.serverOnly)).toEqual(['Remote.md']);
  });
});

describe('binding import', () => {
  it('creates every local note in a new vault after cancelling partial setup', async () => {
    const server = await makeServer();
    const adapter = new MemoryVault({
      'First.md': 'first local note',
      'Second.md': 'second local note',
    });
    const abandonedApi = new MemoryTreeApi(server);
    const engine = await makeEngine(server, adapter, abandonedApi, 'Phone');
    const abandonedBinding = {
      serviceUrl: 'https://service.test',
      vaultId: '90909090909090909090909090909090',
      vaultName: 'Abandoned vault',
      userId: 'binding-user',
      boundAt: 1,
    };
    await engine.store.setPendingBinding(abandonedBinding);
    const firstPlan = planBinding(
      await inventoryLocalNotes(adapter),
      abandonedApi.snapshot(),
      adapter.configDir,
    );
    await collect(applyBinding(firstPlan, {
      tree: engine.tree,
      docs: engine.docs,
      adapter,
      store: engine.store,
      deviceName: 'Phone',
    }));
    expect(abandonedApi.operations.filter(({ type }) => type === 'create')).toHaveLength(2);
    expect((await engine.store.nodes()).every(({ syncedSha256 }) => syncedSha256 !== null)).toBe(true);

    const filesBeforeCancel = await vaultTexts(adapter);
    await engine.store.cancelPendingBinding();
    expect(await vaultTexts(adapter)).toEqual(filesBeforeCancel);

    const newVaultId = '91919191919191919191919191919191';
    const newApi = new MemoryTreeApi(server);
    const newTree = makeTree(newApi, engine.store, adapter, engine.docs, 'Phone', newVaultId);
    await engine.store.setPendingBinding({
      ...abandonedBinding,
      vaultId: newVaultId,
      vaultName: 'New vault',
    });
    const secondPlan = planBinding(
      await inventoryLocalNotes(adapter),
      newApi.snapshot(),
      adapter.configDir,
    );
    await collect(applyBinding(secondPlan, {
      tree: newTree,
      docs: engine.docs,
      adapter,
      store: engine.store,
      deviceName: 'Phone',
    }));

    const creates = newApi.operations.filter(({ type }) => type === 'create');
    expect(creates).toHaveLength(2);
    expect(creates.map(({ name }) => name).sort()).toEqual(['First.md', 'Second.md']);
    expect(newApi.snapshot().nodes.map(({ name }) => name).sort()).toEqual(['First.md', 'Second.md']);
  }, 20_000);

  it('does not replay a binding journal that belongs to another vault', async () => {
    const server = await makeServer();
    const adapter = new MemoryVault();
    const engine = await makeEngine(server, adapter, new MemoryTreeApi(server), 'Phone');
    const otherVaultId = '81818181818181818181818181818181';
    await engine.store.mutate({
      putBindingJournal: [{
        id: `${otherVaultId}:local:${JSON.stringify(['ghost.md'])}`,
        vaultId: otherVaultId,
        action: 'local',
        stage: 'planned',
        path: 'Ghost.md',
        kind: 'note',
      }],
    });
    const emptyPlan: BindingPlan = {
      identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
      reservedLocalPaths: [],
    };

    await expect(collect(applyBinding(emptyPlan, {
      tree: engine.tree,
      docs: engine.docs,
      adapter,
      store: engine.store,
      deviceName: 'Phone',
    }))).resolves.toEqual([]);

    expect(await engine.store.bindingJournal()).toEqual([
      expect.objectContaining({ vaultId: otherVaultId, path: 'Ghost.md', stage: 'planned' }),
    ]);
    expect(adapter.calls).toEqual([]);
  });

  it('imports every category without deletion, keeps both differing texts, and is a no-op when repeated', async () => {
    const server = await makeServer();
    const sameHash = await sha256('same');
    const serverHash = await sha256('server version');
    const remoteHash = await sha256('remote only');
    const initialNodes = [
      node(FOLDER_ID, 'Server folder', 'folder'),
      node(IDENTICAL_ID, 'Same.md', 'note', sameHash),
      node(DIFFER_ID, 'Different.md', 'note', serverHash),
      node(REMOTE_ID, 'Remote.md', 'note', remoteHash),
      node(FILE_ID, 'server.bin', 'file'),
    ];
    putServerText(server, IDENTICAL_ID, 'same');
    putServerText(server, DIFFER_ID, 'server version');
    putServerText(server, REMOTE_ID, 'remote only');
    const adapter = new MemoryVault({
      'Same.md': 'same',
      'Different.md': 'phone version',
      'Local.md': 'local only',
      'asset.pdf': 'never inspect this',
      'Bad?.md': 'nor this',
    });
    const engine = await makeEngine(server, adapter, new MemoryTreeApi(server, initialNodes), 'Phone');
    const plan = planBinding([
      { path: 'Same.md', sha256: sameHash },
      { path: 'Different.md', sha256: await sha256('phone version') },
      { path: 'Local.md', sha256: await sha256('local only') },
      { path: 'asset.pdf', sha256: await sha256('never inspect this') },
      { path: 'Bad?.md', sha256: await sha256('nor this') },
    ], engine.api.snapshot(), adapter.configDir);

    const progress = await collect(applyBinding(plan, {
      tree: engine.tree,
      docs: engine.docs,
      adapter,
      store: engine.store,
      deviceName: 'Phone',
    }));

    expect(progress.at(-1)).toMatchObject({ done: progress.at(-1)?.total });
    expect(progress.map(({ phase }) => phase)).toEqual([
      ...progress.filter(({ phase }) => phase === 'folders').map(() => 'folders' as const),
      ...progress.filter(({ phase }) => phase === 'notes').map(() => 'notes' as const),
    ]);
    const forbiddenPaths = new Set(['asset.pdf', 'Bad?.md', 'server.bin']);
    const boundaryCalls = adapter.calls.filter((call) => {
      if (
        call.method === 'readText'
        || call.method === 'writeText'
        || call.method === 'writeBinary'
        || call.method === 'processText'
        || call.method === 'trash'
      ) {
        return forbiddenPaths.has(call.path);
      }
      if (call.method === 'rename') return forbiddenPaths.has(call.from) || forbiddenPaths.has(call.to);
      return false;
    });
    expect(boundaryCalls).toEqual([]);
    await expect(adapter.readText('Same.md')).resolves.toBe('same');
    await expect(adapter.readText('Different.md')).resolves.toBe('server version');
    await expect(adapter.readText('Different (from Phone).md')).resolves.toBe('phone version');
    await expect(adapter.readText('Local.md')).resolves.toBe('local only');
    await expect(adapter.readText('Remote.md')).resolves.toBe('remote only');
    await expect(adapter.readText('asset.pdf')).resolves.toBe('never inspect this');
    await expect(adapter.readText('Bad?.md')).resolves.toBe('nor this');
    expect(engine.api.operations.some(({ type }) => type === 'delete')).toBe(false);
    expect(adapter.calls.some(({ method }) => method === 'trash')).toBe(false);
    expect(engine.api.snapshot().nodes).toEqual(expect.arrayContaining(initialNodes));

    const beforeSecondApply = await vaultTexts(adapter);
    adapter.calls.splice(0);
    await collect(applyBinding(plan, {
      tree: engine.tree,
      docs: engine.docs,
      adapter,
      store: engine.store,
      deviceName: 'Phone',
    }));

    expect(await vaultTexts(adapter)).toEqual(beforeSecondApply);
    expect(adapter.calls.filter((call) =>
      call.method === 'writeText'
      || call.method === 'processText'
      || call.method === 'createFolder'
      || call.method === 'rename'
      || call.method === 'trash'
    )).toEqual([]);
  }, 15_000);

  it('binding a second device with an identical file adopts the server Yjs state without changing text', async () => {
    const server = await makeServer();
    const api = new MemoryTreeApi(server);
    const firstVault = new MemoryVault({ 'Shared.md': 'hello' });
    const first = await makeEngine(server, firstVault, api, 'Laptop');
    const firstPlan = planBinding(
      await localInfo(firstVault, ['Shared.md']),
      api.snapshot(),
      firstVault.configDir,
    );
    await collect(applyBinding(firstPlan, {
      tree: first.tree,
      docs: first.docs,
      adapter: firstVault,
      store: first.store,
      deviceName: 'Laptop',
    }));
    const created = api.snapshot().nodes.find((candidate) => candidate.name === 'Shared.md');
    if (created === undefined) throw new Error('first binding did not create the server note');
    api.setHash(created.id, await sha256('hello'));

    const secondVault = new MemoryVault({ 'Shared.md': 'hello' });
    const second = await makeEngine(server, secondVault, api, 'Phone');
    const secondPlan = planBinding(
      await localInfo(secondVault, ['Shared.md']),
      api.snapshot(),
      secondVault.configDir,
    );
    expect(paths(secondPlan.identical)).toEqual(['Shared.md']);
    secondVault.calls.splice(0);

    await collect(applyBinding(secondPlan, {
      tree: second.tree,
      docs: second.docs,
      adapter: secondVault,
      store: second.store,
      deviceName: 'Phone',
    }));

    expect(await secondVault.readText('Shared.md')).toBe('hello');
    expect(secondVault.calls).not.toContainEqual(expect.objectContaining({
      method: 'writeText',
      path: 'Shared.md',
    }));
    expect(server.liveText(created.id) ?? server.kapi.text(created.id)).toBe('hello');
    expect(await storedText(second.store, created.id)).toBe('hello');
  }, 15_000);

  it('binds two devices with the same differing file and a fresh second run creates no duplicate copy', async () => {
    const server = await makeServer();
    const serverText = 'server version';
    const localText = 'same local version';
    const api = new MemoryTreeApi(server, [
      node(DIFFER_ID, 'Shared.md', 'note', await sha256(serverText)),
    ]);
    putServerText(server, DIFFER_ID, serverText);

    const laptopVault = new MemoryVault({ 'Shared.md': localText });
    const laptop = await makeEngine(server, laptopVault, api, 'Laptop');
    const laptopPlan = planBinding(
      await inventoryLocalNotes(laptopVault),
      api.snapshot(),
      laptopVault.configDir,
    );
    await collect(applyBinding(laptopPlan, {
      tree: laptop.tree,
      docs: laptop.docs,
      adapter: laptopVault,
      store: laptop.store,
      deviceName: 'Laptop',
    }));
    const laptopCopy = api.snapshot().nodes.find(({ name }) => name === 'Shared (from Laptop).md');
    if (laptopCopy === undefined) throw new Error('laptop conflict copy was not created');
    api.setHash(laptopCopy.id, await sha256(localText));

    const phoneVault = new MemoryVault({ 'Shared.md': localText });
    const phone = await makeEngine(server, phoneVault, api, 'Phone');
    const phonePlan = planBinding(
      await inventoryLocalNotes(phoneVault),
      api.snapshot(),
      phoneVault.configDir,
    );
    await collect(applyBinding(phonePlan, {
      tree: phone.tree,
      docs: phone.docs,
      adapter: phoneVault,
      store: phone.store,
      deviceName: 'Phone',
    }));

    await expect(phoneVault.readText('Shared.md')).resolves.toBe(serverText);
    await expect(phoneVault.readText('Shared (from Laptop).md')).resolves.toBe(localText);
    await expect(phoneVault.readText('Shared (from Phone).md')).resolves.toBe(localText);
    const phoneCopy = api.snapshot().nodes.find(({ name }) => name === 'Shared (from Phone).md');
    if (phoneCopy === undefined) throw new Error('phone conflict copy was not created');
    api.setHash(phoneCopy.id, await sha256(localText));

    const operationsBeforeFreshRun = api.operations.length;
    phoneVault.calls.splice(0);
    const freshPlan = planBinding(
      await inventoryLocalNotes(phoneVault),
      api.snapshot(),
      phoneVault.configDir,
    );
    expect(freshPlan.differ).toEqual([]);
    expect(paths(freshPlan.identical).sort()).toEqual([
      'Shared (from Laptop).md',
      'Shared (from Phone).md',
      'Shared.md',
    ]);

    await collect(applyBinding(freshPlan, {
      tree: phone.tree,
      docs: phone.docs,
      adapter: phoneVault,
      store: phone.store,
      deviceName: 'Phone',
    }));

    expect(api.operations).toHaveLength(operationsBeforeFreshRun);
    expect(phoneVault.calls.filter(({ method }) => method === 'rename')).toEqual([]);
    expect(api.snapshot().nodes.filter(({ name }) => name === 'Shared (from Laptop).md')).toHaveLength(1);
    expect(api.snapshot().nodes.filter(({ name }) => name === 'Shared (from Phone).md')).toHaveLength(1);
  }, 30_000);

  it('sanitizes and bounds device labels and reserves normalized local and server names', async () => {
    expect(sanitizeDeviceLabel('   ')).toBe('this device');
    const server = await makeServer();
    const serverHash = await sha256('server');
    const existingFolder = 'Cafe\u0301 (FROM phone-work---).MD';
    const initialNodes = [
      node(DIFFER_ID, 'Caf\u00e9.md', 'note', serverHash),
      node(RACE_ID, 'Long.md', 'note', serverHash),
    ];
    putServerText(server, DIFFER_ID, 'server');
    putServerText(server, RACE_ID, 'server');
    const adapter = new MemoryVault({
      'Caf\u00e9.md': 'local',
      [`${existingFolder}/asset.pdf`]: 'reservation only',
      'Long.md': 'local',
    });
    const api = new MemoryTreeApi(server, initialNodes);
    const engine = await makeEngine(server, adapter, api, ' Phone/Work:*? ');
    const plan = planBinding(await inventoryLocalNotes(adapter), api.snapshot(), adapter.configDir);

    await collect(applyBinding(plan, {
      tree: engine.tree,
      docs: engine.docs,
      adapter,
      store: engine.store,
      deviceName: ' Phone/Work:*? ',
    }));

    await expect(adapter.readText('Caf\u00e9 (from Phone-Work--- 2).md')).resolves.toBe('local');
    await expect(adapter.readText(`Long (from ${'x'.repeat(32)}).md`)).rejects.toThrow();

    const longAdapter = new MemoryVault({ 'Long.md': 'local' });
    const longEngine = await makeEngine(server, longAdapter, api, 'x'.repeat(80));
    const longPlan = planBinding(
      await localInfo(longAdapter, ['Long.md']),
      api.snapshot(),
      longAdapter.configDir,
    );
    await collect(applyBinding(longPlan, {
      tree: longEngine.tree,
      docs: longEngine.docs,
      adapter: longAdapter,
      store: longEngine.store,
      deviceName: 'x'.repeat(80),
    }));
    await expect(longAdapter.readText(`Long (from ${'x'.repeat(32)}).md`)).resolves.toBe('local');
  }, 20_000);

  it('retries a server-side conflict-copy name collision with the next ordinal', async () => {
    const server = await makeServer();
    const serverHash = await sha256('server');
    putServerText(server, DIFFER_ID, 'server');
    const adapter = new MemoryVault({ 'Different.md': 'phone version' });
    const api = new MemoryTreeApi(server, [node(DIFFER_ID, 'Different.md', 'note', serverHash)]);
    const engine = await makeEngine(server, adapter, api, 'Phone');
    const plan = planBinding(
      await localInfo(adapter, ['Different.md']),
      api.snapshot(),
      adapter.configDir,
    );
    api.addNode(node(RACE_ID, 'Different (from Phone).md', 'note', await sha256('other device')));
    putServerText(server, RACE_ID, 'other device');

    await collect(applyBinding(plan, {
      tree: engine.tree,
      docs: engine.docs,
      adapter,
      store: engine.store,
      deviceName: 'Phone',
    }));

    await expect(adapter.readText('Different.md')).resolves.toBe('server');
    await expect(adapter.readText('Different (from Phone).md')).resolves.toBe('other device');
    await expect(adapter.readText('Different (from Phone 2).md')).resolves.toBe('phone version');
    expect(api.snapshot().nodes.filter(({ name }) => name === 'Different (from Phone 2).md')).toHaveLength(1);
  }, 15_000);

  it('resumes every differing-note await boundary with both texts linked exactly once', async () => {
    const checkpoints = [
      'journal-planned',
      'source-checked',
      'conflict-checked',
      'local-renamed',
      'rename-recorded',
      'conflict-tree-ready',
      'conflict-tree-created',
      'conflict-tree-name-candidate-checked',
      'conflict-tree-name-allocated',
      'conflict-tree-name-intent-recorded',
      'conflict-tree-name-source-checked',
      'conflict-tree-name-target-checked',
      'conflict-tree-name-local-renamed',
      'conflict-tree-name-rename-recorded',
      'conflict-tree-name-placeholder-checked',
      'conflict-tree-name-placeholder-created',
      'conflict-tree-name-server-stat',
      'conflict-tree-name-commit-recorded',
      'conflict-tree-name-hook-replayed',
      'conflict-tree-name-recovery-complete',
      'conflict-tree-flushed',
      'conflict-tree-queue-read',
      'conflict-linked',
      'conflict-attached',
      'conflict-recorded',
      'server-linked',
      'server-attached',
      'server-recorded',
      'done-recorded',
    ];

    for (const checkpoint of checkpoints) {
      const server = await makeServer();
      const serverHash = await sha256('server version');
      putServerText(server, DIFFER_ID, 'server version');
      const adapter = new MemoryVault({ 'Different.md': 'phone version' });
      const api = new MemoryTreeApi(server, [node(DIFFER_ID, 'Different.md', 'note', serverHash)]);
      const engine = await makeEngine(server, adapter, api, 'Phone');
      const plan = planBinding(
        await localInfo(adapter, ['Different.md']),
        api.snapshot(),
        adapter.configDir,
      );
      api.addNode(node(RACE_ID, 'Different (from Phone).md', 'note', await sha256('other device')));
      putServerText(server, RACE_ID, 'other device');
      let injected = false;

      await expect(collect(applyBinding(plan, {
        tree: engine.tree,
        docs: engine.docs,
        adapter,
        store: engine.store,
        deviceName: 'Phone',
        afterAwait: (completed) => {
          if (!injected && completed === checkpoint) {
            injected = true;
            throw new Error(`interrupted after ${checkpoint}`);
          }
        },
      }))).rejects.toThrow(`interrupted after ${checkpoint}`);
      expect(injected).toBe(true);

      engine.tree = makeTree(engine.api, engine.store, engine.adapter, engine.docs, 'Phone');
      await collect(applyBinding(plan, {
        tree: engine.tree,
        docs: engine.docs,
        adapter,
        store: engine.store,
        deviceName: 'Phone',
      }));

      await expect(adapter.readText('Different.md')).resolves.toBe('server version');
      await expect(adapter.readText('Different (from Phone).md')).resolves.toBe('other device');
      await expect(adapter.readText('Different (from Phone 2).md')).resolves.toBe('phone version');
      const journal = await engine.store.bindingJournal();
      expect(journal).toContainEqual(expect.objectContaining({
        action: 'differ',
        stage: 'done',
        path: 'Different.md',
        conflictPath: 'Different (from Phone 2).md',
      }));
      const nodes = await engine.store.nodes();
      expect(nodes.filter(({ path }) => path === 'Different.md')).toHaveLength(1);
      expect(nodes.filter(({ path }) => path === 'Different (from Phone 2).md')).toHaveLength(1);
      expect(api.snapshot().nodes.filter(({ name }) => name === 'Different (from Phone 2).md')).toHaveLength(1);
    }
  }, 120_000);
});

describe('other sync detection', () => {
  it('detects every warning signal, including the array core-plugin format', async () => {
    const adapter = new MemoryVault({
      '.obsidian/core-plugins.json': JSON.stringify(['file-explorer', 'sync']),
      '.obsidian/plugins/remotely-save/main.js': '',
      '.obsidian/plugins/obsidian-livesync/main.js': '',
      '.stfolder': '',
      '.dropbox': '',
      '.Note.md.icloud': '',
      'Note sync-conflict-20261203.md': '',
      'Other (conflicted copy).md': '',
    });

    expect(await detectOtherSync(adapter)).toEqual([
      { kind: 'obsidian-sync', path: '.obsidian/core-plugins.json' },
      { kind: 'remotely-save', path: '.obsidian/plugins/remotely-save' },
      { kind: 'obsidian-livesync', path: '.obsidian/plugins/obsidian-livesync' },
      { kind: 'syncthing', path: '.stfolder' },
      { kind: 'dropbox', path: '.dropbox' },
      { kind: 'icloud-placeholder', path: '.Note.md.icloud' },
      { kind: 'conflict-copy', path: 'Note sync-conflict-20261203.md' },
      { kind: 'conflict-copy', path: 'Other (conflicted copy).md' },
    ]);
  });

  it('detects enabled Obsidian Sync in the object format but ignores a disabled entry', async () => {
    const enabled = new MemoryVault({
      '.obsidian/core-plugins.json': JSON.stringify({ sync: true, canvas: false }),
    });
    const disabled = new MemoryVault({
      '.obsidian/core-plugins.json': JSON.stringify({ sync: false }),
    });

    await expect(detectOtherSync(enabled)).resolves.toContainEqual({
      kind: 'obsidian-sync',
      path: '.obsidian/core-plugins.json',
    });
    await expect(detectOtherSync(disabled)).resolves.toEqual([]);
  });

  it('detects exact hidden markers that are absent from the loaded-file listing', async () => {
    const adapter = new MemoryVault({}, '.obsidian', {
      '.obsidian/core-plugins.json': JSON.stringify({ sync: true }),
      '.obsidian/plugins/remotely-save/main.js': '',
      '.obsidian/plugins/obsidian-livesync/main.js': '',
      '.stfolder': '',
      '.dropbox': '',
      '.Hidden.md.icloud': '',
    });

    expect(await adapter.list()).toEqual([]);
    expect(await detectOtherSync(adapter)).toEqual([
      { kind: 'obsidian-sync', path: '.obsidian/core-plugins.json' },
      { kind: 'remotely-save', path: '.obsidian/plugins/remotely-save' },
      { kind: 'obsidian-livesync', path: '.obsidian/plugins/obsidian-livesync' },
      { kind: 'syncthing', path: '.stfolder' },
      { kind: 'dropbox', path: '.dropbox' },
      { kind: 'icloud-placeholder', path: '.Hidden.md.icloud' },
    ]);
  });

  it('reports an unreadable core-plugin file but treats malformed JSON as not enabled', async () => {
    const unreadable = new MemoryVault({ '.obsidian/core-plugins.json': '[]' });
    vi.spyOn(unreadable, 'readText').mockRejectedValueOnce(new Error('permission denied'));
    const malformed = new MemoryVault({ '.obsidian/core-plugins.json': '{' });

    await expect(detectOtherSync(unreadable)).resolves.toContainEqual({
      kind: 'unreadable',
      path: '.obsidian/core-plugins.json',
    });
    await expect(detectOtherSync(malformed)).resolves.toEqual([]);
  });
});

describe('note backup', () => {
  it('writes a readable zip containing exactly the requested note paths', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 3, 4, 5, 6));
    const adapter = new MemoryVault({
      'One.md': 'one',
      'Folder/Two.md': 'two',
      'Excluded.md': 'not in the backup',
    });

    const path = await backupNotes(adapter, ['One.md', 'Folder/Two.md']);
    const binary = adapter.binary(path);
    if (binary === null) throw new Error('backup was not written');
    const archive = unzipSync(binary);

    expect(path).toBe('Akashic Records backups/backup-20261203-040506.zip');
    expect(Object.keys(archive).sort()).toEqual(['Folder/Two.md', 'One.md']);
    expect(strFromU8(archive['One.md']!)).toBe('one');
    expect(strFromU8(archive['Folder/Two.md']!)).toBe('two');
    expect(adapter.calls).toContainEqual({ method: 'writeBinary', path, data: binary });
    expect(adapter.calls).not.toContainEqual({ method: 'readText', path: 'Excluded.md' });
  });
});

class MemoryTreeApi implements TreeApi {
  readonly operations: TreeOp[] = [];
  private readonly nodes = new Map<string, NodeView>();
  private sequence = 0;

  constructor(
    private readonly server: TestServer,
    initialNodes: NodeView[] = [],
  ) {
    for (const initial of initialNodes) this.nodes.set(initial.id, { ...initial });
  }

  async getTree(_vaultId: string): Promise<TreeSnapshot> {
    return this.snapshot();
  }

  async applyOps(_vaultId: string, operations: TreeOp[]): Promise<{ results: OpResult[] }> {
    const results: OpResult[] = [];
    for (const operation of operations) {
      this.operations.push({ ...operation });
      if (operation.type !== 'create') throw new Error(`unsupported binding test operation ${operation.type}`);
      const existing = [...this.nodes.values()].find((candidate) =>
        candidate.parent_id === (operation.parent_id ?? null)
        && nameKey(candidate.name) === nameKey(operation.name ?? '')
      );
      if (existing !== undefined) {
        results.push({ op_id: operation.op_id, status: 'name_taken', node: { ...existing } });
        continue;
      }
      const created: NodeView = {
        id: operation.node_id,
        parent_id: operation.parent_id ?? null,
        name: operation.name ?? '',
        kind: operation.kind ?? 'note',
        revision: 1,
        text_sha256: null,
        content: null,
        mount: null,
      };
      this.nodes.set(created.id, created);
      this.sequence++;
      if (created.kind === 'note' && !this.server.kapi.documents.has(created.id)) {
        putServerText(this.server, created.id, '');
      }
      results.push({ op_id: operation.op_id, status: 'ok', node: { ...created } });
    }
    return { results };
  }

  snapshot(): TreeSnapshot {
    return {
      seq: this.sequence,
      nodes: [...this.nodes.values()].map((candidate) => ({ ...candidate })),
    };
  }

  setHash(nodeId: string, hash: string): void {
    const current = this.nodes.get(nodeId);
    if (current === undefined) throw new Error(`unknown node ${nodeId}`);
    this.nodes.set(nodeId, { ...current, text_sha256: hash });
  }

  addNode(value: NodeView): void {
    this.nodes.set(value.id, { ...value });
  }
}

async function makeServer(): Promise<TestServer> {
  const server = await startTestServer();
  servers.push(server);
  return server;
}

async function makeEngine(
  server: TestServer,
  adapter: MemoryVault,
  api: MemoryTreeApi,
  deviceName: string,
): Promise<EngineFixture> {
  const store = await openLocalStore(`sync-binding-${databaseSequence++}`, new IDBFactory());
  const docs = new DocManager({
    api: {
      issuePasses: async (nodeIds) => {
        const now = Math.floor(Date.now() / 1_000);
        return {
          passes: nodeIds.map((nodeId) => ({
            node_id: nodeId,
            pass: server.keys.mintPass({
              sub: 'binding-user',
              sid: `binding-${deviceName}`,
              doc: nodeId,
              mode: 'edit',
              iat: now,
              exp: now + 300,
            }),
            mode: 'edit' as const,
            expires_in: 300,
          })),
        };
      },
    },
    store,
    adapter,
    syncUrl: server.url,
    createSocket: (url) => new HocuspocusProviderWebsocket({
      url,
      WebSocketPolyfill: WebSocket,
      delay: 10,
      minDelay: 10,
      maxDelay: 20,
      jitter: false,
      maxAttempts: 3,
    }),
    now: () => Date.now() / 1_000,
    retryScheduler: {
      set: (callback, delay) => setTimeout(callback, delay),
      clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
  });
  const tree = makeTree(api, store, adapter, docs, deviceName);
  const fixture = { adapter, api, docs, store, tree };
  engines.push(fixture);
  return fixture;
}

function makeTree(
  api: MemoryTreeApi,
  store: LocalStore,
  adapter: MemoryVault,
  docs: DocManager,
  deviceName: string,
  vaultId = '90909090909090909090909090909090',
): TreeSync {
  return new TreeSync({
    api,
    store,
    adapter,
    vaultId,
    deviceName,
    docs,
    files: NOOP_FILE_HOOKS,
    maxFileBytes: () => 268_435_456,
  });
}

function node(
  id: string,
  name: string,
  kind: NodeView['kind'],
  textSha256: string | null = null,
  parentId: string | null = null,
): NodeView {
  return {
    id,
    parent_id: parentId,
    name,
    kind,
    revision: 1,
    text_sha256: textSha256,
    content: null,
    mount: null,
  };
}

async function localInfo(adapter: MemoryVault, pathsToRead: string[]): Promise<LocalNoteInfo[]> {
  return Promise.all(pathsToRead.map(async (path) => ({
    path,
    sha256: await sha256(await adapter.readText(path)),
  })));
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function putServerText(server: TestServer, nodeId: string, text: string): void {
  const document = new Y.Doc();
  if (text !== '') document.getText('content').insert(0, text);
  server.kapi.documents.set(nodeId, Y.encodeStateAsUpdate(document));
  document.destroy();
}

async function storedText(store: LocalStore, nodeId: string): Promise<string> {
  const document = new Y.Doc();
  for (const update of await store.updates(nodeId)) Y.applyUpdate(document, update);
  const text = document.getText('content').toString();
  document.destroy();
  return text;
}

function paths(entries: BindingPlan['identical']): string[] {
  return entries.map(({ path }) => path);
}

async function collect<T>(values: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const value of values) result.push(value);
  return result;
}

async function vaultTexts(adapter: MemoryVault): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await adapter.list()) {
    if (entry.kind === 'file' && !entry.path.endsWith('.zip')) {
      result[entry.path] = await adapter.readText(entry.path);
    }
  }
  return result;
}
