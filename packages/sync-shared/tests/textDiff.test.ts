import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { applyTextDiff } from '../src/index.js';

function containsLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('applyTextDiff', () => {
  it('applies the minimal diff and keeps a concurrent remote insert', () => {
    const a = new Y.Doc();
    a.clientID = 1;
    a.getText('content').insert(0, 'hello world');
    const b = new Y.Doc();
    b.clientID = 2;
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    applyTextDiff(a.getText('content'), 'hello brave world');
    b.getText('content').insert(0, '> ');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    expect(a.getText('content').toString()).toBe('> hello brave world');
    expect(b.getText('content').toString()).toBe('> hello brave world');
  });

  it('returns false and emits no update for identical text', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'unchanged');
    const onUpdate = vi.fn();
    doc.on('update', onUpdate);

    expect(applyTextDiff(text, 'unchanged')).toBe(false);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('uses one transaction with the requested origin', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'before');
    const origins: unknown[] = [];
    doc.on('afterTransaction', (transaction) => origins.push(transaction.origin));

    expect(applyTextDiff(text, 'after', 'disk')).toBe(true);
    expect(text.toString()).toBe('after');
    expect(origins).toEqual(['disk']);
  });

  it('never splits a surrogate pair during emoji edits', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, '👍');
    const inserted: string[] = [];
    text.observe((event) => {
      for (const operation of event.delta) {
        if (typeof operation.insert === 'string') inserted.push(operation.insert);
      }
    });

    expect(applyTextDiff(text, '👎')).toBe(true);
    expect(text.toString()).toBe('👎');
    expect(inserted.every((value) => !containsLoneSurrogate(value))).toBe(true);
  });
});
