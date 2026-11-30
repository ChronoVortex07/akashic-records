# Installing Learning Suite Core (provisional)

Release files: `plugins/core/dist/learning-suite-core/` → `manifest.json`, `main.js`, `styles.css` (+ `SHA256SUMS`).
Build them with `scripts/plugin.sh check`. Requires Obsidian **1.11.4+**, desktop or mobile.

## Desktop (Windows)

1. Copy the three files into `<vault>\.obsidian\plugins\learning-suite-core\`. Over VS Code Remote-SSH,
   right-click the `dist/learning-suite-core` folder → **Download**, or use
   `scp -r cvms02:/srv/dev/worktrees/learning-suite/main/plugins/core/dist/learning-suite-core .`
2. Obsidian → Settings → Community plugins → turn on community plugins if asked → reload the list → enable
   **Learning Suite Core**.
3. Optional integrity check (PowerShell): `Get-FileHash main.js` must match `SHA256SUMS`.

## Android, iPad, iPhone

Mobile has no file picker for plugins. Use the vault's sync:

- **Obsidian Sync**: on desktop, Settings → Sync → enable "Installed community plugins" (and plugin settings).
  After the desktop install, the plugin arrives on the other devices; enable it in Settings → Community plugins.
- **iCloud / Syncthing / other folder sync**: make sure `.obsidian/plugins/` is included. The desktop install
  then propagates.
- **Android without sync**: in a file manager with hidden files shown, copy `learning-suite-core/` into
  `<vault>/.obsidian/plugins/`, then restart Obsidian and enable the plugin.
- **iOS/iPadOS without sync of `.obsidian`**: the Files app hides dot-folders, so this route is awkward. Use vault
  sync, or tell me and we'll pick another route.

## Configure (every device)

1. Settings → **Learning Suite Core**:
   - **Service URL**: `https://knowledge-api.chronovortex.dev` (once exposed), or `http://127.0.0.1:8792` for a
     local service on the same machine.
   - **Access token**: pick or create a secret (e.g. named `knowledge-api-token`) and paste **this device's**
     token into it. The plugin settings keep only the secret's name. The value stays in this device's secret
     storage and does not travel with the vault.
   - **Connection timeout**: default 10 s.
2. Click **Test connection**, or use the command palette: *Learning Suite Core: Test connection*. The ribbon icon
   (plug) or the *Open connection status* command shows the full status view.

Settings sync between devices, but each device needs its own token value under the same secret name. Use one
token per device so a single device can be revoked.
