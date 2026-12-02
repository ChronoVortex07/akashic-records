import { Modal, Setting, type App } from 'obsidian';
import type { SessionManager } from '../account/session';
import { API_VERSION_HEADER, CLIENT_API_VERSION, parseDevices, safeJson, type DeviceInfo } from '../client/contract';
import { NetworkError, type HttpResponse, type HttpTransport } from '../client/transport';
import { endpoint } from '../client/url';

type RequestResult = { ok: true; response: HttpResponse } | { ok: false; message: string };

export class DevicesModal extends Modal {
  constructor(
    app: App,
    private readonly baseUrl: string,
    private readonly sessions: SessionManager,
    private readonly transport: HttpTransport,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle('Signed-in devices');
    this.contentEl.setText('Loading devices…');
    void this.refresh();
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private async refresh(): Promise<void> {
    const result = await this.request('GET', '/v2/devices');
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
    this.renderDevices(parsed.value.devices);
  }

  private renderDevices(devices: DeviceInfo[]): void {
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
          button.setDisabled(true);
          errorEl.setText('');
          const result = await this.request('DELETE', `/v2/devices/${encodeURIComponent(device.id)}`);
          if (!result.ok || result.response.status !== 200) {
            errorEl.setText(result.ok ? 'Could not sign out that device. Try again.' : result.message);
            button.setDisabled(false);
            return;
          }
          await this.refresh();
        }));
      }
    }
  }

  private showError(message: string): void {
    this.contentEl.empty();
    this.contentEl.createDiv({ cls: 'akashic-error', text: message });
  }

  private async request(method: 'GET' | 'DELETE', path: string): Promise<RequestResult> {
    try {
      let token = await this.sessions.getAccessToken();
      if (token === null) return { ok: false, message: 'Sign in to view your devices.' };
      let response = await this.send(method, path, token);
      if (response.status === 401) {
        token = await this.sessions.onUnauthorized();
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
