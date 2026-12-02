import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import * as Y from 'yjs';

const fixtureUrl = new URL('../../../contracts/sync/yjs-hello.bin', import.meta.url);

it('keeps the cross-language hello document fixture stable', () => {
  const doc = new Y.Doc();
  doc.clientID = 1;
  doc.getText('content').insert(0, 'hello');
  const encoded = Y.encodeStateAsUpdate(doc);

  if (process.env.UPDATE_SYNC_FIXTURES === '1') {
    writeFileSync(fileURLToPath(fixtureUrl), encoded);
  }

  expect(Buffer.from(encoded)).toEqual(readFileSync(fixtureUrl));
});
