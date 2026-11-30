// Self-hosted update channel for suite plugins (ADR-009).
//
// check():   GET /v1/plugins -> verify signature -> compare with the running build.
// install(): download every file, verify size + SHA-256 against the SIGNED list, validate the
//            manifest, and only then write: styles, manifest, main.js, and release.json LAST
//            (the completion marker), each read back and re-hashed. An interrupted install leaves
//            no marker, so the next check offers the release again.
// The caller reloads the plugin afterwards. Nothing here runs in the background.

import { API_VERSION_HEADER, CLIENT_API_VERSION, parsePlugins, safeJson } from '../client/contract';
import { describeHttpFailure } from '../client/connection';
import { NetworkError, describeError, type HttpResponse, type HttpTransport } from '../client/transport';
import { endpoint } from '../client/url';
import { MAX_RELEASE_FILE_BYTES, sha256Hex, verifyRelease, type ReleaseDoc } from './release';

export interface InstalledBuild {
  release_id: string;
  seq: number;
  commit: string;
}

/** Files in the target plugin's own folder. */
export interface PluginFolder {
  read(name: string): Promise<ArrayBuffer | null>;
  write(name: string, data: ArrayBuffer): Promise<void>;
}

export type RequestContext = { ok: true; baseUrl: string; token: string; timeoutMs: number } | { ok: false; reason: string };

export type UpdateStateKind = 'idle' | 'checking' | 'up_to_date' | 'available' | 'installing' | 'installed' | 'unavailable' | 'failed';

export interface AvailableRelease {
  releaseId: string;
  seq: number;
  commit: string;
  /** Older than the running build: the newer one was withdrawn (yanked). */
  rollback: boolean;
  /** Already on disk (e.g. delivered by vault sync): only a reload is needed. */
  onDisk: boolean;
}

export interface UpdateSnapshot {
  readonly kind: UpdateStateKind;
  readonly message: string;
  readonly hint?: string;
  readonly available?: AvailableRelease;
  readonly checkedAt?: number;
}

export interface UpdaterDeps {
  pluginId: string;
  installed: InstalledBuild | null;
  publicKeyPem: string;
  transport: HttpTransport;
  getContext: () => RequestContext;
  folder: PluginFolder;
  subtle: SubtleCrypto;
  /** True if this app satisfies the release's minimum version (Obsidian's requireApiVersion). */
  appSatisfies: (minVersion: string) => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface Pending {
  doc: ReleaseDoc;
  releaseJson: string;
  onDisk: boolean;
}

class Deadline extends Error {}

export class UpdateService {
  private snapshot: UpdateSnapshot = { kind: 'idle', message: 'Not checked yet' };
  private readonly listeners = new Set<(s: UpdateSnapshot) => void>();
  private pending: Pending | null = null;
  private busy: Promise<UpdateSnapshot> | null = null;
  private disposed = false;

  constructor(private readonly deps: UpdaterDeps) {}

  getSnapshot(): UpdateSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (s: UpdateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  check(): Promise<UpdateSnapshot> {
    return this.exclusive(async () => {
      this.pending = null;
      this.set({ kind: 'checking', message: 'Checking for updates…' });
      return this.finish(await this.runCheck());
    });
  }

  install(): Promise<UpdateSnapshot> {
    return this.exclusive(async () => {
      if (!this.pending) {
        const checked = await this.runCheck();
        if (!this.pending) return this.finish(checked);
      }
      const pending = this.pending!;
      this.set({ ...this.snapshot, kind: 'installing', message: `Installing ${pending.doc.release_id}…` });
      return this.finish(await this.runInstall(pending));
    });
  }

  // --- internals ----------------------------------------------------------------------

  private exclusive(fn: () => Promise<UpdateSnapshot>): Promise<UpdateSnapshot> {
    if (this.disposed) return Promise.resolve(this.snapshot);
    if (this.busy) return this.busy;
    const run = fn()
      .catch((err: unknown) => this.finish({ kind: 'failed', message: `Update failed: ${describeError(err)}` }))
      .finally(() => {
        this.busy = null;
      });
    this.busy = run;
    return run;
  }

  private finish(next: UpdateSnapshot): UpdateSnapshot {
    this.set({ ...next, checkedAt: this.deps.now?.() ?? Date.now() });
    return this.snapshot;
  }

  private set(next: UpdateSnapshot): void {
    if (this.disposed) return;
    this.snapshot = next;
    for (const l of [...this.listeners]) {
      try {
        l(next);
      } catch {
        // a broken view must not break updates
      }
    }
  }

  private async get(path: string, ctx: Extract<RequestContext, { ok: true }>): Promise<HttpResponse> {
    const request = this.deps.transport({
      url: endpoint(ctx.baseUrl, path),
      method: 'GET',
      headers: { Authorization: `Bearer ${ctx.token}`, Accept: '*/*', [API_VERSION_HEADER]: String(CLIENT_API_VERSION) },
    });
    request.catch(() => undefined);
    const setTimer = this.deps.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    const clearTimer = this.deps.clearTimer ?? ((h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>));
    let timer: unknown;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimer(() => reject(new Deadline()), ctx.timeoutMs);
    });
    try {
      return await Promise.race([request, deadline]);
    } finally {
      clearTimer(timer);
    }
  }

  private failure(err: unknown, ctx: { token: string } | null): UpdateSnapshot {
    const redact = (t: string) => (ctx ? t.split(ctx.token).join('[redacted]') : t);
    if (err instanceof Deadline) return { kind: 'failed', message: 'The update server did not answer in time', hint: 'Check the connection and try again.' };
    if (err instanceof NetworkError) return { kind: 'failed', message: redact(`Could not reach the update server: ${err.message}`) };
    return { kind: 'failed', message: redact(`Update failed: ${describeError(err)}`) };
  }

  private async runCheck(): Promise<UpdateSnapshot> {
    const ctx = this.deps.getContext();
    if (!ctx.ok) return { kind: 'unavailable', message: ctx.reason, hint: 'Configure the service URL and token first.' };
    let response: HttpResponse;
    try {
      response = await this.get('/v1/plugins', ctx);
    } catch (err) {
      return this.failure(err, ctx);
    }
    if (response.status === 404) {
      return { kind: 'unavailable', message: 'This service does not offer plugin updates', hint: 'Update the service (it needs the plugin-updates capability).' };
    }
    if (response.status !== 200) {
      const outcome = describeHttpFailure(response);
      return { kind: 'failed', message: outcome.message.split(ctx.token).join('[redacted]'), hint: outcome.hint };
    }
    const listing = parsePlugins(safeJson(response.text));
    if (!listing.ok) return { kind: 'failed', message: `Unexpected update listing (${listing.reason})` };
    const entry = listing.value.plugins.find((p) => p.id === this.deps.pluginId);
    if (!entry) return { kind: 'up_to_date', message: 'No release has been published for this plugin yet' };

    const verified = await verifyRelease(this.deps.subtle, this.deps.publicKeyPem, entry.current.release_json, entry.current.signature);
    if (!verified.ok) {
      return { kind: 'failed', message: `Refusing the published release: ${verified.reason}`, hint: 'Nothing was installed. Ask the operator to re-publish with the correct key.' };
    }
    const doc = verified.value;
    if (doc.plugin_id !== this.deps.pluginId || doc.release_id !== entry.current.release_id || doc.seq !== entry.current.seq) {
      return { kind: 'failed', message: 'Refusing the published release: its signed metadata does not match the listing' };
    }
    const installed = this.deps.installed;
    if (installed && installed.release_id === doc.release_id && installed.commit === doc.commit) {
      return { kind: 'up_to_date', message: `Up to date (${doc.release_id})` };
    }
    if (!this.deps.appSatisfies(doc.min_app_version)) {
      return { kind: 'failed', message: `${doc.release_id} needs Obsidian ${doc.min_app_version} or newer`, hint: 'Update Obsidian, then check again.' };
    }
    const onDiskBytes = await this.deps.folder.read('release.json').catch(() => null);
    const onDisk = onDiskBytes !== null && new TextDecoder().decode(onDiskBytes) === entry.current.release_json;
    const rollback = installed !== null && doc.seq < installed.seq;
    this.pending = { doc, releaseJson: entry.current.release_json, onDisk };
    return {
      kind: 'available',
      message: onDisk
        ? `${doc.release_id} is already on this device — reload to use it`
        : rollback
          ? `${doc.release_id} is available (rollback: the newer build was withdrawn)`
          : `${doc.release_id} is available`,
      available: { releaseId: doc.release_id, seq: doc.seq, commit: doc.commit, rollback, onDisk },
    };
  }

  private async runInstall(pending: Pending): Promise<UpdateSnapshot> {
    const { doc } = pending;
    if (pending.onDisk) {
      this.pending = null;
      return { kind: 'installed', message: `${doc.release_id} is on disk; reloading to activate it` };
    }
    const ctx = this.deps.getContext();
    if (!ctx.ok) return { kind: 'unavailable', message: ctx.reason };

    // 1. Download and verify everything before touching the plugin folder.
    const downloaded = new Map<string, ArrayBuffer>();
    for (const file of doc.files) {
      let response: HttpResponse;
      try {
        response = await this.get(`/v1/plugins/${doc.plugin_id}/releases/${doc.release_id}/files/${file.name}`, ctx);
      } catch (err) {
        return this.failure(err, ctx);
      }
      if (response.status !== 200) return { kind: 'failed', message: `Download of ${file.name} failed (HTTP ${response.status}); nothing was changed` };
      const data = response.body ?? new TextEncoder().encode(response.text).buffer;
      if (data.byteLength !== file.size || data.byteLength > MAX_RELEASE_FILE_BYTES) {
        return { kind: 'failed', message: `${file.name} has the wrong size; nothing was changed` };
      }
      if ((await sha256Hex(this.deps.subtle, data)) !== file.sha256) {
        return { kind: 'failed', message: `${file.name} does not match the signed release; nothing was changed` };
      }
      downloaded.set(file.name, data);
    }
    const manifest = safeJson(new TextDecoder().decode(downloaded.get('manifest.json'))) as Record<string, unknown> | undefined;
    if (!manifest || manifest.id !== doc.plugin_id || manifest.version !== doc.version) {
      return { kind: 'failed', message: 'The release manifest does not match its signed metadata; nothing was changed' };
    }

    // 2. Write, completion marker last, re-reading each file to confirm what landed.
    const order = ['styles.css', 'manifest.json', 'main.js'].filter((n) => downloaded.has(n));
    const marker = new TextEncoder().encode(pending.releaseJson).buffer;
    const writes: [string, ArrayBuffer][] = [...order.map((n) => [n, downloaded.get(n)!] as [string, ArrayBuffer]), ['release.json', marker]];
    for (const [name, data] of writes) {
      await this.deps.folder.write(name, data);
      const back = await this.deps.folder.read(name);
      if (!back || (await sha256Hex(this.deps.subtle, back)) !== (await sha256Hex(this.deps.subtle, data))) {
        return { kind: 'failed', message: `Writing ${name} could not be verified; the update is incomplete`, hint: 'Check for updates again to retry.' };
      }
    }
    this.pending = null;
    return { kind: 'installed', message: `${doc.release_id} installed; reloading to activate it` };
  }
}
