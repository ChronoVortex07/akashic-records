# Publishing to the Obsidian community directory — findings (2026-11-30)

Sources (read 2026-11-30; the old `docs.obsidian.md/Developer+policies` URL is dead): Obsidian's
[Submit your plugin](https://docs.obsidian.md/Plugins/Releasing/Submit+your+plugin), and in
[obsidian-developer-docs `en/Community directory/`](https://github.com/obsidianmd/obsidian-developer-docs/tree/main/en/Community%20directory):
*Developer policies*, *Submission requirements for plugins*, *Set up and claim*, *Manage your plugin or theme*.

## Process

1. Public GitHub repo with **`README.md`, `LICENSE`, `manifest.json` at the root**.
2. A GitHub release whose **tag equals the manifest version** (format `x.y.z` only), with `main.js`,
   `manifest.json` and optionally `styles.css` attached as files.
3. Sign in at **community.obsidian.md** with an Obsidian account, link GitHub (to prove repo ownership), and
   *Add your plugin*. It's no longer a pull request to `obsidian-releases`.
4. **Automated review** with on-page guidance; human review and turnaround time aren't stated. After **every
   release** the directory re-scans the manifest, assets and source, and "verifies that the build matches what's
   committed". Fixes are re-checked on the next release.
5. Once listed, Obsidian's own updater installs new GitHub releases on desktop **and mobile**.

## What applies to this project

| Rule (quoted or paraphrased) | Impact |
|---|---|
| Plugins must not "Install or update themselves or their dependencies." | **The self-update channel (ADR-009) must be compiled out of the directory build.** Directory users update through Obsidian. |
| "Plugins can keep their source code in a private repository, and only make a repository with built release assets public" (with the directory's GitHub App given read access to the source) | `learning-suite` can stay private. Add a **public release repo** (e.g. `learning-suite-core`) holding README, LICENSE, manifest and releases. |
| LICENSE file required; license clearly indicated | Choose a license (open question Q5). |
| README disclosures: "Network use. Clearly explain which remote services are used and why"; "An account is required for full access" | State that it connects only to the configured knowledge-api server, and that it needs a self-hosted server plus a device token. |
| No client-side telemetry; no obfuscation | Already true. |
| Description ≤ 250 characters, ends with a period, no emoji, don't start with "This is a plugin" | Current description fits; drop "Provisional". |
| `id` unique, without "obsidian" | `learning-suite-core` is free in `community-plugins.json` (checked 2026-11-30). **Fix the final id/name before submitting**: renaming later is not covered by the docs. |
| Versions `x.y.z`, tag = manifest version | Directory releases need a real version bump each time (`0.1.1`, `0.1.2`…), unlike the channel's `-bN`. `versions.json` maps versions to the minimum app version. |
| Build must match committed source | The channel's release stamp (`__LS_RELEASE__`) is not in the source; the directory build must be **unstamped** (or the stamp committed). Verify how the scan reproduces the build. |

## Not covered by the docs (risks to accept or test)

- Whether a plugin that is useless without a **private, self-hosted backend** is accepted. Nothing says it isn't,
  but the backend's source being private could draw a "closed source: case by case" review. Publishing the
  backend (or at least a self-hosting guide) removes the doubt.
- Whether a plugin may live in a monorepo subfolder (the two-repo layout above sidesteps this).
- Renaming or re-identifying a plugin after publication.

## Suggested shape

Two build flavours from one source tree. A *channel* build (today's, with the self-updater) serves personal
test devices. A *directory* build has no updater code and an unstamped version from `manifest.json`, and its
releases are mirrored to the public release repo by script or a GitHub Action. A device runs one or the other,
never both.
