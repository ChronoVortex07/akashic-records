# Obsidian community directory — status and submission

**Status (2026-11-30): ready to submit; the owner submits.** Release `0.1.0` is built by GitHub Actions in the
public repo `ChronoVortex07/akashic-records`. Sources for the rules below (read 2026-11-30): Obsidian's
[Submit your plugin](https://docs.obsidian.md/Plugins/Releasing/Submit+your+plugin) and, in
[obsidian-developer-docs `en/Community directory/`](https://github.com/obsidianmd/obsidian-developer-docs/tree/main/en/Community%20directory),
*Developer policies*, *Submission requirements for plugins*, *Set up and claim*, *Manage your plugin or theme*.

## Submitting (owner, once)

1. Go to **community.obsidian.md**, sign in with your Obsidian account, and **link your GitHub account**
   (`ChronoVortex07`). This proves you own the repository.
2. *Add your plugin* → repository `ChronoVortex07/akashic-records`. The directory reads `manifest.json` from the
   HEAD of `main` and the files from the release tagged with that version.
3. Confirm you'll keep supporting the plugin (or transfer or remove it later).
4. The review is **automated** and shows guidance on the page. Fix anything it flags, then publish a new
   version with `scripts/release.sh x.y.z` (a new release triggers a fresh review).

After every later release the directory re-scans the manifest, assets and source, and checks that the build
matches what's committed.

## Requirements and how they're met

| Rule | Met by |
|---|---|
| Public repo with `README.md`, `LICENSE`, `manifest.json` at the root | Root files; MIT license |
| Release tag = manifest version, `x.y.z` only; `main.js`, `manifest.json`, `styles.css` attached | `release.yml` refuses a mismatched tag; the packaging gate refuses a non-`x.y.z` version |
| Must not "install or update themselves" | Self-update channel removed from source (ADR-010) |
| README disclosures: network use, account required | README "Requirements and disclosures" |
| No client-side telemetry, no obfuscation | None; the bundle is first-party code only (unminified source in the repo) |
| Description ≤ 250 chars, ends with a period, no emoji, not "This is a plugin…" | Enforced by `check-package.mjs` |
| `id` unique, no "obsidian" | `akashic-records`, free in `community-plugins.json` on 2026-11-30 |
| Source reviewable on GitHub | The whole project is public |
| Code-quality guidelines | `eslint-plugin-obsidianmd` recommended config in CI: 0 errors, 1 deliberate warning (declarative settings need Obsidian 1.13) |

## Not covered by the docs (watch the automated review for these)

- **A plugin that needs a self-hosted server.** Allowed with disclosure as far as the policies say. The server is
  open source in the same repo and the README explains self-hosting.
- **Plugin source in a subfolder** (`plugins/core/`) with the release files at the root.
- **Usefulness.** Phase 0 is a connection-check plugin. Nothing in the policies requires more, but a human
  reviewer might ask.
- **Renaming the id later** isn't covered, so treat `akashic-records` as permanent.
