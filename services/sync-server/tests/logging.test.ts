import { describe, expect, it } from 'vitest';

import { installConsoleSanitizer } from '../src/logger.js';
import { MemoryKapi, startTestServer, testKeys } from '../src/testing.js';

describe('logging boundary', () => {
  it('drops upstream arguments before writing JSON logs', async () => {
    const passSentinel = 'eyJhbGciOiJFZERTQSJ9.sensitive-pass.signature';
    const noteSentinel = 'private note text must not be logged';
    const documentName = `${passSentinel}-${noteSentinel}`;
    const keys = testKeys();
    const server = await startTestServer({ kapi: new MemoryKapi([keys.jwk]), keys });
    const originalWrite = process.stdout.write;
    let output = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    const restoreConsole = installConsoleSanitizer();

    try {
      const frame = queuedFrame(documentName, noteSentinel);
      await new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(server.url);
        const timer = setTimeout(() => reject(new Error('upstream queue limit did not close')), 4_000);
        socket.addEventListener('open', () => {
          for (let index = 0; index < 1_002; index += 1) socket.send(frame);
        });
        socket.addEventListener('close', () => {
          clearTimeout(timer);
          resolve();
        });
        socket.addEventListener('error', () => {
          // The close event carries completion for this deliberately rejected socket.
        });
      });
    } finally {
      restoreConsole();
      process.stdout.write = originalWrite;
      await server.stop();
    }

    expect(output).toContain('"event":"upstream-log"');
    expect(output).not.toContain(passSentinel);
    expect(output).not.toContain(noteSentinel);
  });
});

function queuedFrame(documentName: string, noteText: string): ArrayBuffer {
  const name = Buffer.from(documentName, 'utf8');
  const note = Buffer.from(noteText, 'utf8');
  if (name.length >= 128) throw new Error('test document name is too long for one-byte varuint');
  const frame = Buffer.concat([
    Buffer.from([name.length]),
    name,
    Buffer.from([0]),
    note,
  ]);
  return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;
}
