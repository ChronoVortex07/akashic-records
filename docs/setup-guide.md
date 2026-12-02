# Setup guide — Akashic Records

Connect Obsidian on each of your devices to your knowledge service. You do this **once per device**.

**You need:**

- Obsidian **1.11.4 or newer** (Settings → About).
- Your knowledge service's URL. For the hosted accounts beta, use
  `https://api.chronovortex.dev/akashic-records`; directory `0.1.1` users may switch to it too because it also
  serves API v1. (Run your own: see the README's *Self-hosting*.)
- For the account beta (API v2), an account approved or invited by the operator (unless that server allows open
  joining). For stable `0.1.1` (API v1), a device token from the operator.

---

## Sign in from Obsidian (BRAT account beta, API v2)

Install the account beta through BRAT (the section below), or select an account beta zip (route C). In Settings →
**Akashic Records**, enter `https://api.chronovortex.dev/akashic-records` as the **Service URL**, set the
**Device name**, and click **Sign in** on the **Account** row.
Obsidian opens the service's page in the system browser; sign in with a configured identity provider or an email
code. After success, the browser returns a one-time code to Obsidian, which exchanges it for that device's session.
Once signed in, account and device-management pages are available at
`https://akashic-records.chronovortex.dev/account`.

If the browser cannot reopen Obsidian, it shows a short one-time fallback code instead. Return to Settings →
Akashic Records → **Enter sign-in code**, click **Enter code**, and enter that code to finish. The command palette
also has **Akashic Records: Sign in**, **Sign out**, and **Enter sign-in code**.

Each device signs in separately and appears on the account's device list. Refresh credentials stay in Obsidian's
device-local secret storage, not in the vault. The **Account** row shows the signed-in account and a **Sign out**
button. Under **Signed-in devices**, click **Manage devices** to view the list and sign out another device.
Use **Akashic Records: Test connection** from the command palette to check the connection.

## Legacy v1 device token (supported until milestone 4)

One token per device, so a lost phone can be revoked on its own:

```bash
cd /srv/prod/stacks/akashic-records        # or deploy/ for a local install
docker compose run --rm tokens tokens create --name ipad      # or: windows-desktop, android-phone, iphone
```

The token (`kapi_…`) is printed **once**. Move it to the device through a password manager. Don't paste it into a
note, a chat or a screenshot. To list or revoke tokens: `… tokens list`, `… tokens revoke <id>`.

## Install the plugin

Pick **one** route per device. The release channels have different authentication controls: the community directory
installs stable `0.1.1` with device tokens (API v1); BRAT tracks account betas (API v2). For a manual install, choose
the release that matches the instructions you intend to follow.

### A. Community plugins (stable 0.1.1, API v1): every platform

Settings → **Community plugins** → *Turn on community plugins* if asked → **Browse** → search
**Akashic Records** → *Install* → *Enable*. Updates then arrive through Obsidian's normal *Check for updates*.
The community directory stays on `0.1.1` until milestone 4 while account-capable builds are tested privately.

### Install the beta with BRAT

These are the same on desktop and mobile, including Android, iPad and iPhone:

1. Open Settings → **Community plugins** → **Browse**.
2. Search for **BRAT** by **TfTHacker**, then choose **Install** and **Enable**.
3. Open Settings → **BRAT** → **Add beta plugin**.
4. For the repository, enter `ChronoVortex07/akashic-records`.
5. For the version, choose **Latest version**, then choose **Add plugin**. Because the beta uses the same plugin
   ID, this replaces a community-directory `0.1.1` installation in place.
6. Return to Settings → **Community plugins** and make sure **Akashic Records** is enabled.
7. Open Settings → **Akashic Records** → **Service URL**, enter
   `https://api.chronovortex.dev/akashic-records`, then choose **Sign in**.

BRAT updates the beta when a newer pre-release appears. Obsidian's own community-plugin updater will not downgrade
it to `0.1.1`. Removing Akashic Records from BRAT stops beta tracking but does not replace the installed beta with
the stable build; to return to stable, explicitly install that version and follow the v1 token setup below.

### C. Manually from the zip: desktop and Android

Download `akashic-records-<version>.zip` from the
[Releases page](https://github.com/ChronoVortex07/akashic-records/releases). It contains a folder
`akashic-records` that has to end up at `<your vault>/.obsidian/plugins/akashic-records/`.

- **Windows / macOS / Linux:** extract it, find the vault folder (vault switcher → *Manage vaults* → *Reveal in
  Explorer*), and move the folder into `.obsidian/plugins/` (create `plugins` if missing). Then Settings →
  Community plugins → refresh → enable **Akashic Records**.
- **Android:** extract it with a file manager, turn on *Show hidden files*, and move the folder into
  `<vault>/.obsidian/plugins/` (vaults usually live under *Internal storage → Documents*). Reopen Obsidian and
  enable it.
- **iPad / iPhone:** the Files app can't open `.obsidian`. Use route A or B.

## Configure stable 0.1.1 (API v1, every device)

Settings → **Akashic Records**:

1. **Service URL**: `https://api.chronovortex.dev/akashic-records`. API v1 is served there too, so existing
   directory `0.1.1` users may switch to it. The legacy `https://knowledge-api.chronovortex.dev` host remains
   available temporarily during the migration.
2. **Access token**: choose *create a secret*, name it e.g. `knowledge-api-token`, and paste this device's token.
   The token stays in this device's secret storage. If the vault settings sync, other devices see only the
   *name*, and each stores its own token under that name.
3. Click **Test connection**. You should see **Connected**, the service name, your device's token name and the
   round-trip time.

The plug icon in the left ribbon (or the command *Akashic Records: Open connection status*) opens the status
view at any time.

## Updates

Updates come from stable GitHub releases through Obsidian itself (route A: Settings → Community plugins →
*Check for updates*) or from stable and beta pre-releases through BRAT when tracking **Latest version** (automatic).
A manual install (route C) is updated by repeating it.

## Troubleshooting

| You see | Do this |
|---|---|
| **Not configured** — no access token | For a legacy v1 client, pick or create the secret on *this* device |
| **Authentication failed** | For v1, replace a wrong/revoked token; for v2, start a fresh browser sign-in |
| **Offline** / no response | Check the device's connection; Obsidian keeps working offline. Try again |
| **Cloudflare could not get a response (HTTP 520)** | A transient tunnel problem: try again. If it keeps happening, the server's tunnel needs a look |
| **Request blocked before reaching the service** | Something in front of the server (a login or bot challenge) intercepted the request |
| Plugin not in the list after copying | The folder must be exactly `.obsidian/plugins/akashic-records/` with `manifest.json`, `main.js` and `styles.css` directly inside. Restart Obsidian |
