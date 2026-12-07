import type { Awareness } from 'y-protocols/awareness';

import type { Person } from './contract';

/** An unknown verified uid triggers at most one people lookup per this interval. */
export const UNKNOWN_UID_LOOKUP_MS = 30_000;

const CURSOR_COLORS = [
  '#e53935', '#8e24aa', '#3949ab', '#00897b', '#43a047', '#f4511e', '#6d4c41', '#546e7a',
] as const;

export function cursorColor(identity: string): string {
  let hash = 2166136261;
  for (let index = 0; index < identity.length; index++) {
    hash ^= identity.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return CURSOR_COLORS[(hash >>> 0) % CURSOR_COLORS.length]!;
}

/** One verified roster per binding; install before yCollab subscribes to awareness changes. */
export class Presence {
  private roster = new Map<string, Person>();
  private generation = 0;
  private disposed = false;
  private readonly rawUsers = new WeakMap<object, Record<string, unknown>>();
  private readonly attached = new Map<Awareness, { references: number; rewrite: () => void }>();
  /** When each unknown uid last triggered a lookup. */
  private readonly lookedUp = new Map<string, number>();
  private lookup: Promise<void> | null = null;
  private lookupQueued = false;

  constructor(
    private readonly people: () => Promise<Person[]>,
    // Only an owned binding may retain device labels, after the roster proves it is unshared.
    private readonly ownerId?: string,
    private readonly now: () => number = Date.now,
  ) {}

  async refresh(): Promise<void> {
    const generation = ++this.generation;
    let people: Person[];
    try { people = await this.people(); }
    catch { return; } // Keep verified names, or Someone until the first successful lookup.
    if (this.disposed || generation !== this.generation) return;
    this.roster = new Map(people.map((person) => [person.userId, person]));
    for (const entry of this.attached.values()) entry.rewrite();
  }

  normalise(awareness: Awareness): () => void {
    if (this.disposed) return () => undefined;
    let entry = this.attached.get(awareness);
    if (entry === undefined) {
      let previousUsers = new Map<number, { uid: string; name: string; color: string }>();
      const rewrite = (_change?: unknown, origin?: unknown) => {
        // Local widget eviction must not erase the last normalized identities.
        if (origin === this) return;
        const users = new Map<number, { uid: string; name: string; color: string }>();
        let changed = false;
        for (const [id, state] of awareness.getStates()) {
          if (id === awareness.clientID) continue;
          let user = this.rawUsers.get(state);
          if (user === undefined) {
            const sent: unknown = state.user;
            user = typeof sent === 'object' && sent !== null ? sent as Record<string, unknown> : {};
            this.rawUsers.set(state, user);
          }
          const uid = typeof user.uid === 'string' ? user.uid : '';
          const person = this.roster.get(uid);
          if (person === undefined) this.lookUpUnknown(uid);
          const deviceLabel = uid === this.ownerId && this.roster.size === 1 && person?.role === 'owner';
          const normalized = {
            uid,
            name: deviceLabel && typeof user.name === 'string' ? user.name : person?.displayName ?? 'Someone',
            color: deviceLabel && typeof user.color === 'string' ? user.color : cursorColor(uid),
          };
          const previous = previousUsers.get(id);
          if (previous !== undefined && (previous.uid !== normalized.uid || previous.name !== normalized.name
            || previous.color !== normalized.color)) changed = true;
          state.user = normalized;
          users.set(id, normalized);
        }
        previousUsers = users;
        if (changed) this.rebuildCursors(awareness);
      };
      entry = { references: 0, rewrite };
      this.attached.set(awareness, entry);
      awareness.on('change', rewrite);
      rewrite();
    }
    entry.references++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--entry.references > 0) return;
      awareness.off('change', entry.rewrite);
      this.attached.delete(awareness);
    };
  }

  /**
   * Someone who accepted an invitation after this roster loaded appears with a verified uid the
   * roster lacks (final review B4). Look the roster up again: one request in flight and one
   * queued, and each unknown uid triggers at most one request per UNKNOWN_UID_LOOKUP_MS.
   */
  private lookUpUnknown(uid: string): void {
    if (uid === '' || this.disposed) return;
    const now = this.now();
    const last = this.lookedUp.get(uid);
    if (last !== undefined && now - last < UNKNOWN_UID_LOOKUP_MS) return;
    this.lookedUp.set(uid, now);
    this.lookupQueued = true;
    this.lookup ??= this.drainLookups();
  }

  private async drainLookups(): Promise<void> {
    try {
      while (this.lookupQueued && !this.disposed) {
        this.lookupQueued = false;
        await this.refresh(); // Never rejects: a failed lookup keeps the current roster.
      }
    } finally {
      this.lookup = null;
    }
  }

  private rebuildCursors(awareness: Awareness): void {
    const remote = Array.from(awareness.getStates()).filter(([id]) => id !== awareness.clientID);
    const ids = remote.map(([id]) => id);
    // y-codemirror 0.3.6 compares caret widgets by colour alone. Evict the old
    // widgets before repainting names, without emitting wire-level "update" events.
    for (const id of ids) awareness.states.delete(id);
    try {
      awareness.emit('change', [{ added: [], updated: [], removed: ids }, this]);
    } finally {
      for (const [id, state] of remote) awareness.states.set(id, state);
    }
    awareness.emit('change', [{ added: ids, updated: [], removed: [] }, this]);
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    for (const [awareness, entry] of this.attached) awareness.off('change', entry.rewrite);
    this.attached.clear();
  }
}
