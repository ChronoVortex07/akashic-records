import diff from 'fast-diff';
import type * as Y from 'yjs';

interface Change {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

export function applyTextDiff(text: Y.Text, next: string, origin?: unknown): boolean {
  const current = text.toJSON();
  if (current === next) return false;

  const changes = findChanges(current, next);
  const doc = text.doc;
  if (doc === null) throw new Error('Y.Text must be attached to a Y.Doc');

  doc.transact(() => {
    let offset = 0;
    for (const change of changes) {
      const index = change.oldStart + offset;
      const deleteLength = change.oldEnd - change.oldStart;
      const insertion = next.slice(change.newStart, change.newEnd);
      if (deleteLength > 0) text.delete(index, deleteLength);
      if (insertion.length > 0) text.insert(index, insertion);
      offset += insertion.length - deleteLength;
    }
  }, origin);

  return true;
}

function findChanges(current: string, next: string): Change[] {
  const changes: Change[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  let pending: Change | null = null;

  for (const [operation, value] of diff(current, next)) {
    if (operation === diff.EQUAL) {
      if (pending !== null) {
        changes.push(expandSurrogateBoundary(pending, current, next));
        pending = null;
      }
      oldIndex += value.length;
      newIndex += value.length;
      continue;
    }

    pending ??= {
      oldStart: oldIndex,
      oldEnd: oldIndex,
      newStart: newIndex,
      newEnd: newIndex,
    };
    if (operation === diff.DELETE) {
      oldIndex += value.length;
      pending.oldEnd = oldIndex;
    } else {
      newIndex += value.length;
      pending.newEnd = newIndex;
    }
  }

  if (pending !== null) changes.push(expandSurrogateBoundary(pending, current, next));
  return mergeOverlappingChanges(changes);
}

function expandSurrogateBoundary(change: Change, current: string, next: string): Change {
  const expanded = { ...change };
  if (
    splitsSurrogatePair(current, expanded.oldStart)
    || splitsSurrogatePair(next, expanded.newStart)
  ) {
    expanded.oldStart -= 1;
    expanded.newStart -= 1;
  }
  if (
    splitsSurrogatePair(current, expanded.oldEnd)
    || splitsSurrogatePair(next, expanded.newEnd)
  ) {
    expanded.oldEnd += 1;
    expanded.newEnd += 1;
  }
  return expanded;
}

function splitsSurrogatePair(value: string, index: number): boolean {
  if (index <= 0 || index >= value.length) return false;
  const before = value.charCodeAt(index - 1);
  const after = value.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function mergeOverlappingChanges(changes: Change[]): Change[] {
  const merged: Change[] = [];
  for (const change of changes) {
    const previous = merged.at(-1);
    if (
      previous !== undefined
      && (change.oldStart <= previous.oldEnd || change.newStart <= previous.newEnd)
    ) {
      previous.oldEnd = Math.max(previous.oldEnd, change.oldEnd);
      previous.newEnd = Math.max(previous.newEnd, change.newEnd);
    } else {
      merged.push({ ...change });
    }
  }
  return merged;
}
