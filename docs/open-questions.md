# Assumptions and open questions

## Assumptions (Phase 0)

- A1. Open source (MIT), distributed through the community directory. Plugin id `akashic-records` is final;
  service `knowledge-api`, env prefix `KAPI_` and host `knowledge-api.chronovortex.dev` are internal names.
- A2. Each device gets its own token. The secret *name* syncs with plugin settings, and each device stores its
  own value under that name.
- A3. Devices run Obsidian ≥ 1.11.4 (current release at the time of writing is 1.15.x).
- A4. The vault's existing sync carries `.obsidian/plugins/akashic-records/` between devices. That is the
  practical way to install on iPad and phone (see [setup guide](setup-guide.md)).
- A5. Cloudflare terminates TLS for the public name, as it does for the other cvms02 services.

## Open questions

| # | Question | Blocks |
|---|---|---|
| Q1 | ~~Is the phone iOS or Android?~~ **Answered 2026-11-30:** Android first; iPhone must be supported too | — |
| Q2 | ~~GitHub?~~ **Answered:** public `ChronoVortex07/akashic-records` (2026-11-30) | — |
| Q3 | Gateway block **approved and live 2026-11-30**. Still owed: the Cloudflare route `knowledge-api.chronovortex.dev → http://gateway-caddy-1:80` (dashboard, owner-only) | Remote TLS tests S1–S5 and device tests |
| Q4 | Do Cloudflare zone settings (Bot Fight Mode, WAF, managed challenges) challenge non-browser clients? If so, `requestUrl` gets HTML 403/503. The plugin reports "blocked before reaching the service". Needs a skip rule for this host. | Remote tests |
| Q5 | ~~License?~~ **Answered:** MIT (2026-11-30) | — |
| Q6 | Which vault sync method is used (Obsidian Sync, iCloud, Syncthing, git…)? Does it sync `.obsidian/plugins`? | Install path on mobile; Phase 1 attachment design |
| Q7 | ~~Final branding/IDs?~~ **Answered:** Akashic Records, plugin id `akashic-records` (2026-11-30) | — |
| Q8 | Directory submission: **ready**; the owner submits at community.obsidian.md ([community-directory](community-directory.md)) | Listing |
| Q9 | Phase 1: do later modules (capture, agent, recall) live inside the one `akashic-records` plugin or in separate repositories? (The directory takes one manifest per repo root, ADR-010) | Phase 1 design |
