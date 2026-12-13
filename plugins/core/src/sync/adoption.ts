import type { Adoption, Registry, RootRecord } from './registry';
import type { Binding, LocalStore } from './store';

export type AdoptionStep = 'begun' | 'stopped' | 'exported' | 'imported' | 'copied' |
  'forgotten' | 'registry' | 'active' | 'started' | 'completed';

export interface AdoptionHost {
  registry: Registry;
  parent: LocalStore;
  nested: LocalStore;
  record: RootRecord;
  /** The parent's binding as its runtime runs it; a root started from its record has none stored. */
  sourceBinding(): Promise<Binding>;
  stopParent(nodeIds: readonly string[]): Promise<void>;
  activate(record: RootRecord): Promise<void>;
  start(record: RootRecord): Promise<void>;
  clearMount(): Promise<void>;
  checkpoint?(step: AdoptionStep): Promise<void>;
}

/** The copied marker is the sole authority for retiring the source. Neither
 * database can transact with the other, so every interrupted phase is replayable. */
export async function adoptSubtree(adoption: Adoption, host: AdoptionHost): Promise<void> {
  await transferAdoption(adoption, host);
  await host.clearMount();
  const active = { ...host.record, state: 'active' as const };
  delete active.adoptionNeeded;
  await host.activate(active);
  await host.checkpoint?.('active');
  await host.start(active);
  await host.checkpoint?.('started');
  await host.registry.completeAdoption(adoption.rootId);
  await host.checkpoint?.('completed');
}

/** Loss can finish the hand-over, but must publish the new placement before activation. */
export async function transferAdoption(adoption: Adoption,
  host: Omit<AdoptionHost, 'clearMount' | 'activate' | 'start'>): Promise<void> {
  const { registry, parent, nested } = host;
  const step = async (value: AdoptionStep): Promise<void> => { await host.checkpoint?.(value); };
  await registry.beginAdoption(adoption);
  await step('begun');
  const current = (await registry.pendingAdoptions()).find((row) => row.rootId === adoption.rootId)!;
  if (current.step === 'copying') {
    const identity = await parent.exportSubtree(adoption.mountNodeId, adoption.kind);
    await host.stopParent(identity.nodeIds);
    await step('stopped');
    const data = await parent.exportSubtree(adoption.mountNodeId, adoption.kind);
    await step('exported');
    const binding = await host.sourceBinding();
    const root = host.record;
    data.bindingJournal = data.bindingJournal.map((row) => ({ ...row, vaultId: root.rootId,
      id: row.id.replace(`${adoption.fromRootId}:`, `${root.rootId}:`) }));
    await nested.importSubtree(data);
    await nested.setBinding({ serviceUrl: binding.serviceUrl, userId: binding.userId, boundAt: binding.boundAt,
      vaultId: root.rootId, vaultName: root.name, role: root.role, ownerName: root.ownerName });
    await step('imported');
    await registry.markAdoptionCopied(adoption.rootId);
    await step('copied');
  }
  await finishCopiedAdoption(adoption, host);
}

/** Complete the durable hand-over even when the parent runtime can no longer run. */
export async function finishCopiedAdoption(adoption: Adoption,
  host: Pick<AdoptionHost, 'registry' | 'parent' | 'nested' | 'checkpoint'>): Promise<void> {
  const source = await host.nested.adoptionSource();
  if (source === null) throw new Error('Copied adoption is missing its destination');
  await host.parent.forgetNodes(source.nodeIds);
  await host.checkpoint?.('forgotten');
  await host.registry.adoptSubtreeRows(adoption, source);
  await host.checkpoint?.('registry');
}
