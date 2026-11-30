// Minimal stand-in for the 'obsidian' module in unit tests (aliased in vitest.config.ts).
// Only what the transport adapter needs; UI classes are exercised on real devices.
import { vi } from 'vitest';

export const requestUrl = vi.fn();
export class Notice {
  constructor(public message: string) {}
}
