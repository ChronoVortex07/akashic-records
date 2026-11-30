# Assumptions and open questions

## Assumptions (Phase 0)

- A1. Personal use first. Names are **provisional**: plugin id `learning-suite-core`, service `knowledge-api`,
  env prefix `KAPI_`, candidate host `knowledge-api.chronovortex.dev` (not assumed to exist).
- A2. Each device gets its own token. The secret *name* syncs with plugin settings, and each device stores its
  own value under that name.
- A3. Devices run Obsidian ≥ 1.11.4 (current release at the time of writing is 1.15.x).
- A4. The vault's existing sync carries `.obsidian/plugins/learning-suite-core/` between devices. That is the
  practical way to install on iPad and phone (see [setup guide](setup-guide.md)).
- A5. Cloudflare terminates TLS for the public name, as it does for the other cvms02 services.

## Open questions

| # | Question | Blocks |
|---|---|---|
| Q1 | ~~Is the phone iOS or Android?~~ **Answered 2026-11-30:** Android first; iPhone must be supported too | — |
| Q2 | ~~GitHub mirror?~~ **Answered 2026-11-30:** private `ChronoVortex07/learning-suite`, origin of the bare repo | — |
| Q3 | Gateway block **approved and live 2026-11-30**. Still owed: the Cloudflare route `knowledge-api.chronovortex.dev → http://gateway-caddy-1:80` (dashboard, owner-only) | Remote TLS tests S1–S5 and device tests |
| Q4 | Do Cloudflare zone settings (Bot Fight Mode, WAF, managed challenges) challenge non-browser clients? If so, `requestUrl` gets HTML 403/503. The plugin reports "blocked before reaching the service". Needs a skip rule for this host. | Remote tests |
| Q5 | Project license (MIT? Apache-2.0?) if distribution is ever wanted | Reuse decisions in Phase 1 |
| Q6 | Which vault sync method is used (Obsidian Sync, iCloud, Syncthing, git…)? Does it sync `.obsidian/plugins`? | Install path on mobile; Phase 1 attachment design |
| Q7 | Final branding/IDs before any public distribution (renaming a plugin id later loses its settings) | Distribution only |
| Q8 | Publish to the community directory? Needs: license (Q5), final id/name (Q7), a public release repo, a directory build without the self-updater, README disclosures; see [community-directory](community-directory.md) | Easy install/update on iPad/iPhone without vault sync |
