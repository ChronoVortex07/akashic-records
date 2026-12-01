# Setup guide — Akashic Records

Connect Obsidian on each of your devices to your knowledge service. You do this **once per device**.

**You need:**
- Obsidian **1.11.4 or newer** (Settings → About).
- Your knowledge service's URL, e.g. `https://knowledge-api.chronovortex.dev` (run your own: see the README's
  *Self-hosting*).
- A **device token** for each device (step 1).

---

## 1. Create a device token (on the server)

One token per device, so a lost phone can be revoked on its own:

```bash
cd /srv/prod/stacks/akashic-records        # or deploy/ for a local install
docker compose run --rm tokens tokens create --name ipad      # or: windows-desktop, android-phone, iphone
```

The token (`kapi_…`) is printed **once**. Move it to the device through a password manager. Don't paste it into a
note, a chat or a screenshot. To list or revoke tokens: `… tokens list`, `… tokens revoke <id>`.

## 2. Install the plugin

Pick **one** route per device. All three install the same files, from the GitHub release.

### A. Community plugins (recommended): every platform

Settings → **Community plugins** → *Turn on community plugins* if asked → **Browse** → search
**Akashic Records** → *Install* → *Enable*. Updates then arrive through Obsidian's normal *Check for updates*.

### B. BRAT (beta builds): every platform, including iPad and iPhone

1. Settings → Community plugins → Browse → install and enable **BRAT** ("Beta Reviewers Auto-update Tester").
2. Command palette → *BRAT: Add a beta plugin for testing* → enter `ChronoVortex07/akashic-records` → *Add plugin*.
3. Enable **Akashic Records** under Community plugins. BRAT keeps it updated from new releases.

You can switch between BRAT and the directory listing at any time: remove the plugin from BRAT and keep it
installed; the plugin ID is the same either way.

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

## 3. Configure (every device)

Settings → **Akashic Records**:

1. **Service URL**: `https://knowledge-api.chronovortex.dev`
2. **Access token**: choose *create a secret*, name it e.g. `knowledge-api-token`, and paste this device's token.
   The token stays in this device's secret storage. If the vault settings sync, other devices see only the
   *name*, and each stores its own token under that name.
3. Click **Test connection**. You should see **Connected**, the service name, your device's token name and the
   round-trip time.

The plug icon in the left ribbon (or the command *Akashic Records: Open connection status*) opens the status
view at any time.

## 4. Updates

Updates come from new GitHub releases, through Obsidian itself (route A: Settings → Community plugins → *Check
for updates*) or through BRAT (route B, automatic). A manual install (route C) is updated by repeating it.

## Troubleshooting

| You see | Do this |
|---|---|
| **Not configured** — no access token | Step 3.2: pick or create the secret on *this* device |
| **Authentication failed** | The token is wrong or was revoked: create a new one (step 1) and replace the secret's value |
| **Offline** / no response | Check the device's connection; Obsidian keeps working offline. Try again |
| **Cloudflare could not get a response (HTTP 520)** | A transient tunnel problem: try again. If it keeps happening, the server's tunnel needs a look |
| **Request blocked before reaching the service** | Something in front of the server (a login or bot challenge) intercepted the request |
| Plugin not in the list after copying | The folder must be exactly `.obsidian/plugins/akashic-records/` with `manifest.json`, `main.js` and `styles.css` directly inside. Restart Obsidian |
