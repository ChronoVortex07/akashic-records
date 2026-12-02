import { Modal, Setting, type App } from 'obsidian';
import type { SessionManager } from '../account/session';
import { API_VERSION_HEADER, CLIENT_API_VERSION, parseDevices, safeJson, type DeviceInfo } from '../client/contract';
import { NetworkError, type HttpResponse, type HttpTransport } from '../client/transport';
import { endpoint, normalizeBaseUrl } from '../client/url';

type RequestResult = { ok: true; response: HttpResponse } | { ok: false; message: string };

export class DevicesModal extends Modal {
  private generation = 0;
  private active = false;
  private readonly baseUrl: string;

  constructor(
    app: App,
    baseUrl: string,
    private readonly sessions: SessionManager,
    private readonly transport: HttpTransport,
    private readonly onClosed: () => void = () => undefined,
  ) {
    super(app);
    const normalized = normalizeBaseUrl(baseUrl);
    this.baseUrl = normalized.ok ? normalized.url : '';
  }

  override onOpen(): void {
    this.active = true;
    const generation = ++this.generation;
    this.setTitle('Signed-in devices');
    this.contentEl.setText('Loading devices…');
    void this.refresh(generation);
  }

  override onClose(): void {
    this.active = false;
    this.generation++;
    this.contentEl.empty();
    this.onClosed();
  }

  private isActive(generation: number): boolean {
    return this.active && generation === this.generation;
  }

  private async refresh(generation: number): Promise<void> {
    const result = await this.request('GET', '/v2/devices', generation);
    if (result === null || !this.isActive(generation)) return;
    if (!result.ok) {
      this.showError(result.message);
      return;
    }
    if (result.response.status !== 200) {
      this.showError('Could not load signed-in devices. Try again.');
      return;
    }
    const parsed = parseDevices(safeJson(result.response.text));
    if (!parsed.ok) {
      this.showError('Could not load signed-in devices. Try again.');
      return;
    }
    this.renderDevices(parsed.value.devices, generation);
  }

  private renderDevices(devices: DeviceInfo[], generation: number): void {
    this.contentEl.empty();
    const errorEl = this.contentEl.createDiv({ cls: 'akashic-error' });
    if (devices.length === 0) {
      this.contentEl.createEl('p', { text: 'No signed-in devices.' });
      return;
    }
    for (const device of devices) {
      const setting = new Setting(this.contentEl)
        .setName(device.current ? `${device.name} — This device` : device.name)
        .setDesc(`${platformLabel(device.platform)} · Last seen ${formatLastSeen(device.last_seen_at)}`);
      if (!device.current) {
        setting.addButton((button) => button.setButtonText('Sign out').onClick(async () => {
          if (!this.isActive(generation)) return;
          button.setDisabled(true);
          errorEl.setText('');
          const result = await this.request('DELETE', `/v2/devices/${encodeURIComponent(device.id)}`, generation);
          if (result === null || !this.isActive(generation)) return;
          if (!result.ok || result.response.status !== 200) {
            errorEl.setText(result.ok ? 'Could not sign out that device. Try again.' : result.message);
            button.setDisabled(false);
            return;
          }
          await this.refresh(generation);
        }));
      }
    }
  }

  private showError(message: string): void {
    this.contentEl.empty();
    this.contentEl.createDiv({ cls: 'akashic-error', text: message });
  }

  private async request(method: 'GET' | 'DELETE', path: string, generation: number): Promise<RequestResult | null> {
    if (!this.isActive(generation)) return null;
    try {
      let token = await this.sessions.getAccessToken(this.baseUrl);
      if (!this.isActive(generation)) return null;
      if (token === null) return { ok: false, message: 'Sign in to view your devices.' };
      let response = await this.send(method, path, token);
      if (!this.isActive(generation)) return null;
      if (response.status === 401) {
        token = await this.sessions.onUnauthorized(this.baseUrl, token);
        if (!this.isActive(generation)) return null;
        if (token === null) return { ok: false, message: 'Sign in again to view your devices.' };
        response = await this.send(method, path, token);
      }
      return { ok: true, response };
    } catch (error) {
      if (error instanceof NetworkError) {
        return { ok: false, message: 'Could not reach the service. Check your connection and try again.' };
      }
      return { ok: false, message: 'Could not load signed-in devices. Try again.' };
    }
  }

  private send(method: 'GET' | 'DELETE', path: string, token: string): Promise<HttpResponse> {
    return this.transport({
      url: endpoint(this.baseUrl, path),
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
      },
    });
  }
}

function platformLabel(platform: DeviceInfo['platform']): string {
  if (platform === 'macos') return 'macOS';
  if (platform === 'ios') return 'iOS';
  return platform.charAt(0).toUpperCase() + platform.slice(1);
}

function formatLastSeen(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}
