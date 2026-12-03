import { Compartment, EditorState, Prec, Transaction, type Extension } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { editorInfoField } from 'obsidian';
import type { Awareness } from 'y-protocols/awareness';
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';

import { TEXT_KEY } from '@akashic-records/sync-shared';

const CURSOR_COLORS = [
  '#e53935',
  '#8e24aa',
  '#3949ab',
  '#00897b',
  '#43a047',
  '#f4511e',
  '#6d4c41',
  '#546e7a',
] as const;

/** The editor-facing subset implemented by SyncEngine and by the plugin's mutable engine host. */
export interface EditorSyncEngine {
  readonly deviceName: string;
  readonly deviceSessionId: string;
  nodeIdForPath(path: string): Promise<string | null>;
  attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc>;
  detach(nodeId: string): void;
  awareness(nodeId: string): Awareness | null;
  ingestDisk(nodeId: string, text: string): Promise<void>;
  subscribe(fn: () => void): () => void;
}

/** Binds Obsidian source editors to their note document without replacing the whole editor value. */
export function syncEditorExtension(engine: EditorSyncEngine): Extension {
  const collaboration = new Compartment();
  const plugin = ViewPlugin.fromClass(class {
    private path: string | null;
    private nodeId: string | null = null;
    private sessionId: string | null = null;
    private undoManager: Y.UndoManager | null = null;
    private binding = false;
    private destroyed = false;
    private generation = 0;
    private readonly unsubscribe: () => void;

    constructor(private readonly view: EditorView) {
      this.path = editorPath(view.state);
      this.unsubscribe = engine.subscribe(() => {
        if (this.nodeId !== null && this.sessionId !== engine.deviceSessionId) this.release();
        void this.bind();
      });
      void this.bind();
    }

    update(update: ViewUpdate): void {
      const path = editorPath(update.state);
      if (path === this.path) return;
      this.release();
      this.path = path;
      void this.bind();
    }

    destroy(): void {
      this.destroyed = true;
      this.unsubscribe();
      this.release(false);
    }

    private async bind(): Promise<void> {
      const path = this.path;
      if (this.destroyed || this.binding || this.nodeId !== null || path === null) return;
      this.binding = true;
      const generation = this.generation;
      const sessionId = engine.deviceSessionId;
      let attachedId: string | null = null;
      try {
        const nodeId = await engine.nodeIdForPath(path);
        if (nodeId === null || !this.isCurrent(path, generation, sessionId)) return;

        // The editor may hold a disk edit which arrived after DocManager's startup inventory.
        await engine.ingestDisk(nodeId, this.view.state.doc.toString());
        if (!this.isCurrent(path, generation, sessionId)) return;
        const document = await engine.attach(nodeId, 'live');
        attachedId = nodeId;
        if (!this.isCurrent(path, generation, sessionId)) return;
        const awareness = engine.awareness(nodeId);
        if (awareness === null) throw new Error('Live note awareness is unavailable');
        awareness.setLocalStateField('user', {
          name: engine.deviceName,
          color: cursorColor(engine.deviceSessionId),
        });

        const ytext = document.getText(TEXT_KEY);
        const undoManager = new Y.UndoManager(ytext, { trackedOrigins: new Set() });
        const next = ytext.toJSON();
        const change = minimalChange(this.view.state.doc.toString(), next);
        const extension = [
          yCollab(ytext, awareness, { undoManager }),
          // y-codemirror marks remote editor transactions; keep them out of Obsidian's CM history.
          EditorState.transactionExtender.of((transaction) =>
            transaction.annotation(ySyncAnnotation) === undefined
              ? null
              : { annotations: Transaction.addToHistory.of(false) }),
          // This keymap consumes undo/redo before Obsidian's history keymap can see the event.
          Prec.highest(keymap.of(yUndoManagerKeymap)),
        ];
        this.view.dispatch({
          ...(change === null ? {} : { changes: change }),
          effects: collaboration.reconfigure(extension),
          annotations: Transaction.addToHistory.of(false),
        });
        this.nodeId = nodeId;
        this.sessionId = engine.deviceSessionId;
        this.undoManager = undoManager;
      } catch {
        // A later engine/status notification retries the binding.
      } finally {
        if (attachedId !== null && this.nodeId !== attachedId) engine.detach(attachedId);
        this.binding = false;
      }
    }

    private isCurrent(path: string, generation: number, sessionId: string): boolean {
      return !this.destroyed
        && this.path === path
        && this.generation === generation
        && engine.deviceSessionId === sessionId;
    }

    private release(reconfigure = true): void {
      this.generation++;
      if (reconfigure && !this.destroyed) {
        this.view.dispatch({ effects: collaboration.reconfigure([]) });
      }
      this.undoManager?.destroy();
      this.undoManager = null;
      if (this.nodeId !== null) engine.detach(this.nodeId);
      this.nodeId = null;
      this.sessionId = null;
    }
  });
  return [collaboration.of([]), plugin];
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

function cursorColor(sessionId: string): string {
  let hash = 2166136261;
  for (let index = 0; index < sessionId.length; index++) {
    hash ^= sessionId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return CURSOR_COLORS[(hash >>> 0) % CURSOR_COLORS.length]!;
}
