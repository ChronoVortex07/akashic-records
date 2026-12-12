import {
  Annotation, Compartment, EditorState, Prec, Transaction, type ChangeDesc, type Extension, type Text,
} from '@codemirror/state';
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { editorInfoField, type TFile } from 'obsidian';
import type { Awareness } from 'y-protocols/awareness';
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';

import { TEXT_KEY } from '@akashic-records/sync-shared';
import { cursorColor, type Presence } from './presence';
const INITIAL_BIND_RETRY_MS = 100;
const MAX_BIND_RETRY_MS = 5_000;

/** The editor-facing subset implemented by SyncEngine and by the plugin's mutable engine host. */
export interface EditorSyncEngine {
  readonly userId: string;
  readonly presence: Presence | null;
  isReadOnly(path: string): boolean;
  readonly deviceName: string;
  readonly deviceSessionId: string;
  readonly bindingToken: object;
  nodeIdForPath(path: string): Promise<string | null>;
  attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc>;
  detach(nodeId: string): void;
  awareness(nodeId: string): Awareness | null;
  ingestDisk(nodeId: string, text: string, baseline?: Y.Doc): Promise<void>;
  subscribe(fn: () => void): () => void;
  /** Emits a node id when its live provider, and so its Awareness, was replaced. */
  subscribeAwareness(fn: (nodeId: string) => void): () => void;
}

/** Binds Obsidian source editors to their note document without replacing the whole editor value. */
export function syncEditorExtension(
  engine: EditorSyncEngine,
  onLocalEdit?: (file: TFile, before: Text, after: Text, changes: ChangeDesc, nodeId: string, view: object) => void,
  onRemoteEdit?: (file: TFile, after: Text, changes: ChangeDesc, view: object) => void,
  onClose?: (file: TFile, view: object) => void,
): Extension {
  const collaboration = new Compartment();
  const permission = new Compartment();
  const alignment = Annotation.define<boolean>();
  const readOnly = (path: string | null) => path !== null && engine.isReadOnly(path);
  const permissions = () => [
    EditorState.readOnly.compute([editorInfoField], (state) => readOnly(editorPath(state))),
    EditorView.editable.compute([editorInfoField], (state) => !readOnly(editorPath(state))),
  ];
  const viewerBoundary = Prec.highest(EditorState.transactionFilter.of((transaction) => {
    if (transaction.docChanged && readOnly(editorPath(transaction.startState))
      && editorPath(transaction.startState) === editorPath(transaction.state)
      && transaction.annotation(ySyncAnnotation) === undefined && !transaction.annotation(alignment)) return [];
    return transaction;
  }));
  const fileIdentityBoundary = Prec.highest(EditorState.transactionFilter.of((transaction) => {
    if (editorPath(transaction.startState) === editorPath(transaction.state)) return transaction;
    return [transaction, { effects: collaboration.reconfigure([]) }];
  }));
  const plugin = ViewPlugin.fromClass(class {
    // A Yjs update is mirrored to every other leaf. Keep a position space per
    // view without retaining the editor or its DOM in pending offers.
    private readonly viewId = {};
    private path: string | null;
    private nodeId: string | null = null;
    private sessionId: string | null = null;
    private bindingToken: object | null = null;
    private undoManager: Y.UndoManager | null = null;
    private ytext: Y.Text | null = null;
    private handover: { nodeId: string; baseline: Y.Doc } | null = null;
    private awareness: Awareness | null = null;
    private offPresence: (() => void) | null = null;
    private binding = false;
    private bindPending = false;
    private bindRetryTimer: number | null = null;
    private bindRetryMs = INITIAL_BIND_RETRY_MS;
    private destroyed = false;
    private generation = 0;
    private readonly unsubscribe: () => void;
    private readonly unsubscribeAwareness: () => void;

    constructor(private readonly view: EditorView) {
      this.path = editorPath(view.state);
      this.unsubscribe = engine.subscribe(() => {
        this.view.dispatch({ effects: permission.reconfigure(permissions()) });
        if (
          this.nodeId !== null
          && (this.sessionId !== engine.deviceSessionId || this.bindingToken !== engine.bindingToken)
        ) this.release();
        else this.rebindAwareness();
        this.requestBind();
      });
      this.unsubscribeAwareness = engine.subscribeAwareness((nodeId) => {
        if (nodeId === this.nodeId) this.rebindAwareness();
      });
      this.requestBind();
    }

    update(update: ViewUpdate): void {
      const path = editorPath(update.state);
      if (path === this.path) {
        if (!update.docChanged) return;
        for (const transaction of update.transactions) {
          const file = transaction.state.field(editorInfoField, false)?.file;
          if (!file || !transaction.docChanged) continue;
          if (this.nodeId === null || transaction.annotation(ySyncAnnotation) !== undefined ||
            transaction.annotation(alignment) || transaction.annotation(Transaction.remote)) {
            onRemoteEdit?.(file, transaction.newDoc, transaction.changes, this.viewId);
          } else {
            onLocalEdit?.(file, transaction.startState.doc, transaction.newDoc, transaction.changes, this.nodeId, this.viewId);
          }
        }
        return;
      }
      // The transaction filter has already removed yCollab before this update can reach it.
      const previous = update.startState.field(editorInfoField, false)?.file;
      if (previous) onClose?.(previous, this.viewId);
      this.release(false);
      this.path = path;
      this.requestBind();
    }

    destroy(): void {
      const file = this.view.state.field(editorInfoField, false)?.file;
      if (file) onClose?.(file, this.viewId);
      this.destroyed = true;
      this.unsubscribe();
      this.unsubscribeAwareness();
      this.bindPending = false;
      this.clearBindRetry();
      this.release(false);
    }

    private requestBind(): void {
      if (this.destroyed) return;
      this.bindPending = true;
      this.clearBindRetry();
      if (!this.binding) void this.drainBindings();
    }

    private async drainBindings(): Promise<void> {
      if (this.binding || this.destroyed) return;
      this.binding = true;
      try {
        while (this.bindPending && !this.destroyed) {
          this.bindPending = false;
          if (await this.bindOnce()) {
            this.scheduleBindRetry();
            break;
          }
        }
      } finally {
        this.binding = false;
        if (this.bindPending && !this.destroyed && this.bindRetryTimer === null) {
          void this.drainBindings();
        }
      }
    }

    /** Returns true when a current binding failed transiently and should be retried with backoff. */
    private async bindOnce(): Promise<boolean> {
      const path = this.path;
      if (this.destroyed || this.nodeId !== null || path === null) return false;
      const generation = this.generation;
      const sessionId = engine.deviceSessionId;
      const bindingToken = engine.bindingToken;
      let attachedId: string | null = null;
      try {
        const nodeId = await engine.nodeIdForPath(path);
        if (nodeId === null || !this.isCurrent(path, generation, sessionId, bindingToken)) return false;

        const document = await engine.attach(nodeId, 'live');
        attachedId = nodeId;
        if (!this.isCurrent(path, generation, sessionId, bindingToken)) return false;
        if (engine.awareness(nodeId) === null) throw new Error('Live note awareness is unavailable');

        while (this.isCurrent(path, generation, sessionId, bindingToken)) {
          // Ingest only a stable editor snapshot. If typing wins the await, repeat with the newer value.
          const snapshot = this.view.state.doc.toString();
          if (this.handover?.nodeId === nodeId) await engine.ingestDisk(nodeId, snapshot, this.handover.baseline);
          else await engine.ingestDisk(nodeId, snapshot);
          if (!this.isCurrent(path, generation, sessionId, bindingToken)) return false;
          if (this.view.state.doc.toString() !== snapshot) continue;

          // No await is allowed between the stable-snapshot check and the single alignment dispatch.
          // The provider can be replaced during the ingest (final review B3): bind the current one.
          const awareness = engine.awareness(nodeId);
          if (awareness === null) throw new Error('Live note awareness is unavailable');
          this.installIdentity(awareness);
          const ytext = document.getText(TEXT_KEY);
          const undoManager = new Y.UndoManager(ytext, { trackedOrigins: new Set() });
          const change = minimalChange(snapshot, ytext.toJSON());
          this.view.dispatch({
            ...(change === null ? {} : { changes: change }),
            effects: collaboration.reconfigure(collaborationExtension(ytext, awareness, undoManager)),
            annotations: [Transaction.addToHistory.of(false), alignment.of(true)],
          });
          this.nodeId = nodeId;
          this.sessionId = engine.deviceSessionId;
          this.bindingToken = engine.bindingToken;
          this.undoManager = undoManager;
          this.ytext = ytext;
          this.awareness = awareness;
          this.handover?.baseline.destroy();
          this.handover = null;
          this.bindRetryMs = INITIAL_BIND_RETRY_MS;
          // Newly installed y-codemirror plugins calculate decorations on their first update.
          this.view.dispatch({});
          return false;
        }
        return false;
      } catch {
        return this.isCurrent(path, generation, sessionId, bindingToken);
      } finally {
        if (attachedId !== null && this.nodeId !== attachedId) {
          this.offPresence?.();
          this.offPresence = null;
          engine.detach(attachedId);
        }
      }
    }

    /** Verified local identity first, then Presence, before yCollab subscribes to the awareness. */
    private installIdentity(awareness: Awareness): void {
      awareness.setLocalStateField('user', {
        uid: engine.userId,
        name: engine.deviceName,
        color: cursorColor(engine.deviceSessionId),
      });
      this.offPresence?.();
      this.offPresence = engine.presence?.normalise(awareness) ?? null;
    }

    /**
     * A replaced provider (an unchanged-access kick, a failed connection) brings a new Awareness
     * for the same document. Rebind yCollab to it, keeping the text binding and undo history.
     */
    private rebindAwareness(): void {
      const nodeId = this.nodeId;
      const ytext = this.ytext;
      const undoManager = this.undoManager;
      if (this.destroyed || nodeId === null || ytext === null || undoManager === null) return;
      const awareness = engine.awareness(nodeId);
      if (awareness === null || awareness === this.awareness) return;
      this.installIdentity(awareness);
      this.awareness = awareness;
      // y-codemirror's view plugins read their awareness only when constructed, and CodeMirror keeps
      // a plugin instance across a reconfigure that still contains it: remove them, then reinstall.
      // Both dispatches are synchronous, so no editor change can fall between them.
      this.view.dispatch({ effects: collaboration.reconfigure([]) });
      this.view.dispatch({
        effects: collaboration.reconfigure(collaborationExtension(ytext, awareness, undoManager)),
      });
      // Newly installed y-codemirror plugins calculate decorations on their first update.
      this.view.dispatch({});
    }

    private scheduleBindRetry(): void {
      if (this.destroyed || this.path === null || this.nodeId !== null || this.bindRetryTimer !== null) return;
      const delay = this.bindRetryMs;
      this.bindRetryMs = Math.min(MAX_BIND_RETRY_MS, this.bindRetryMs * 2);
      this.bindRetryTimer = window.setTimeout(() => {
        this.bindRetryTimer = null;
        this.bindPending = true;
        if (!this.binding) void this.drainBindings();
      }, delay);
    }

    private clearBindRetry(): void {
      if (this.bindRetryTimer !== null) window.clearTimeout(this.bindRetryTimer);
      this.bindRetryTimer = null;
    }

    private isCurrent(path: string, generation: number, sessionId: string, bindingToken: object): boolean {
      return !this.destroyed
        && this.path === path
        && this.generation === generation
        && engine.deviceSessionId === sessionId
        && engine.bindingToken === bindingToken;
    }

    private release(reconfigure = true): void {
      if (reconfigure && this.nodeId !== null && this.ytext?.doc && this.sessionId === engine.deviceSessionId) {
        this.handover?.baseline.destroy();
        const baseline = new Y.Doc();
        Y.applyUpdate(baseline, Y.encodeStateAsUpdate(this.ytext.doc));
        this.handover = { nodeId: this.nodeId, baseline };
      } else if (!reconfigure) {
        this.handover?.baseline.destroy();
        this.handover = null;
      }
      this.generation++;
      this.bindRetryMs = INITIAL_BIND_RETRY_MS;
      this.clearBindRetry();
      if (reconfigure && !this.destroyed) {
        this.view.dispatch({ effects: collaboration.reconfigure([]) });
      }
      this.undoManager?.destroy();
      this.undoManager = null;
      this.ytext = null;
      this.awareness = null;
      this.offPresence?.();
      this.offPresence = null;
      if (this.nodeId !== null) engine.detach(this.nodeId);
      this.nodeId = null;
      this.sessionId = null;
      this.bindingToken = null;
    }
  });
  return [collaboration.of([]), permission.of(permissions()), viewerBoundary, fileIdentityBoundary, plugin];
}

function collaborationExtension(ytext: Y.Text, awareness: Awareness, undoManager: Y.UndoManager): Extension {
  return [
    yCollab(ytext, awareness, { undoManager }),
    // y-codemirror marks remote editor transactions; keep them out of Obsidian's CM history.
    EditorState.transactionExtender.of((transaction) =>
      transaction.annotation(ySyncAnnotation) === undefined
        ? null
        : { annotations: Transaction.addToHistory.of(false) }),
    // This keymap consumes undo/redo before Obsidian's history keymap can see the event.
    Prec.highest(keymap.of(yUndoManagerKeymap)),
  ];
}

function editorPath(state: EditorState): string | null {
  return state.field(editorInfoField, false)?.file?.path ?? null;
}

function minimalChange(current: string, next: string): { from: number; to: number; insert: string } | null {
  if (current === next) return null;
  let prefix = 0;
  const prefixLimit = Math.min(current.length, next.length);
  while (prefix < prefixLimit && current.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  if (splitsSurrogate(current, prefix) || splitsSurrogate(next, prefix)) prefix--;

  let suffix = 0;
  const suffixLimit = Math.min(current.length - prefix, next.length - prefix);
  while (
    suffix < suffixLimit
    && current.charCodeAt(current.length - suffix - 1) === next.charCodeAt(next.length - suffix - 1)
  ) suffix++;
  const currentEnd = current.length - suffix;
  const nextEnd = next.length - suffix;
  return { from: prefix, to: currentEnd, insert: next.slice(prefix, nextEnd) };
}

function splitsSurrogate(value: string, index: number): boolean {
  if (index <= 0 || index >= value.length) return false;
  const before = value.charCodeAt(index - 1);
  const after = value.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}
