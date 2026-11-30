# Setup guide — Learning Suite Core

Connect Obsidian on each of your devices to your knowledge service. You do this **once per device**; after
that, new builds of the plugin arrive inside Obsidian on their own.

**You need:**
- Obsidian **1.11.4 or newer** (Settings → About).
- The service URL: `https://knowledge-api.chronovortex.dev`.
- A **device token** for each device (step 1).
- The plugin zip from the newest release on the [Releases page](https://github.com/ChronoVortex07/learning-suite/releases).
  The repository is private, so sign in to GitHub in the browser first.

---

## 1. Create a device token (on the server)

One token per device, so a lost phone can be revoked on its own:

```bash
cd /srv/prod/stacks/learning-suite
docker compose run --rm tokens tokens create --name ipad      # or: windows-desktop, android-phone, iphone
```

The token (`kapi_…`) is printed **once**. Move it to the device through a password manager. Don't paste it into a
note, a chat or a screenshot. To list or revoke tokens: `… tokens list`, `… tokens revoke <id>`.

## 2. Install the plugin

The zip contains a folder `learning-suite-core` (with `manifest.json`, `main.js`, `styles.css`) and `INSTALL.txt`.
The folder has to end up at:

```
<your vault>/.obsidian/plugins/learning-suite-core/
```

### Windows (or macOS / Linux desktop)

1. Download `learning-suite-core-<release>.zip` and extract it.
2. Find the vault folder: in Obsidian, open the vault switcher (bottom-left vault name → *Manage vaults*) and
   use *Reveal in Explorer*. Open `.obsidian`, then `plugins` (create `plugins` if it doesn't exist).
3. Move the extracted `learning-suite-core` folder into `plugins`.
4. Obsidian → Settings → **Community plugins** → *Turn on community plugins* if asked → refresh the installed list
   → enable **Learning Suite Core**.

### Android

1. Download the zip in the browser, then open it in a file manager (e.g. *Files by Google*) and **extract** it.
2. In the file manager's settings, turn on **Show hidden files** (`.obsidian` starts with a dot).
3. Move the `learning-suite-core` folder into `<vault>/.obsidian/plugins/`. The vault usually lives under
   *Internal storage → Documents → <vault name>*. Obsidian shows the path in the vault switcher.
4. Force-close and reopen Obsidian → Settings → Community plugins → enable **Learning Suite Core**.

### iPad / iPhone

The iOS Files app **cannot show `.obsidian`**, so the zip can't be dropped in directly. Use the sync you already
have, and install on a desktop first:

| Your vault syncs with… | Do this |
|---|---|
| **Obsidian Sync** | On the desktop: Settings → Sync → turn on *Installed community plugins* and *Active community plugin list*. Install there (above). On the iPad, wait for the sync, then enable the plugin under Community plugins. |
| **iCloud Drive** | Install on a Mac or Windows PC with iCloud Drive into the iCloud vault folder (`iCloud Drive/Obsidian/<vault>/.obsidian/plugins/`). It syncs to the iPad. |
| **Syncthing / Möbius Sync / other folder sync** | Make sure `.obsidian` is included in the sync, install on the desktop, and let it sync. |
| **Nothing (vault only on the iPad)** | No convenient route yet. The community-directory listing (in progress) will allow installing from inside Obsidian. Until then, an app that can write hidden folders (e.g. *a-Shell* with `pickFolder`, then `unzip`) is the fallback. |

## 3. Configure (every device)

Settings → **Learning Suite Core**:

1. **Service URL**: `https://knowledge-api.chronovortex.dev`
2. **Access token**: choose *create a secret*, name it e.g. `knowledge-api-token`, and paste this device's token.
   The token stays in this device's secret storage. If the vault settings sync, other devices see only the
   *name*, and each stores its own token under that name.
3. Click **Test connection**. You should see **Connected**, the service name, your device's token name and the
   round-trip time.

The plug icon in the left ribbon (or the command *Learning Suite Core: Open connection status*) opens the status
view at any time.

## 4. Updates

When Obsidian starts, the plugin asks the service once whether a newer build exists. If one does, a notice
appears with **Install**. The plugin checks the build's signature and every file before replacing anything, then
reloads itself. If a reload isn't possible, the notice asks you to restart Obsidian.

- *Check for plugin updates* (command palette) checks immediately.
- Settings → *Install updates automatically on this device* skips the notice on this device only.
- If vault sync already carried the new files to this device, the notice says **Reload** and nothing is
  downloaded.

## Troubleshooting

| You see | Do this |
|---|---|
| **Not configured** — no access token | Step 3.2: pick or create the secret on *this* device |
| **Authentication failed** | The token is wrong or was revoked: create a new one (step 1) and replace the secret's value |
| **Offline** / no response | Check the device's connection; Obsidian keeps working offline. Try again |
| **Cloudflare could not get a response (HTTP 520)** | A transient tunnel problem: try again. If it keeps happening, the server's tunnel needs a look |
| **Request blocked before reaching the service** | Something in front of the server (a login or bot challenge) intercepted the request |
| Update **refused** (signature/hash) | Nothing was installed. The build on the server isn't one you signed. Tell the operator |
| Plugin not in the list after copying | The folder must be exactly `.obsidian/plugins/learning-suite-core/` with the three files directly inside. Restart Obsidian |
