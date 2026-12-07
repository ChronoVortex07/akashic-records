# Akashic folders — UI mockups (owner-approved 2026-12-07)

Sources of the Design canvas https://claude.ai/artifact/QrXGYJD43G7VeE38PJonS6 (private to the owner). Each `.dc.html`
is one screen with inline styles (the `support.js`/`x-dc` runtime is the canvas's; read them as static HTML).

| File | Screen |
|---|---|
| `Main.dc.html` | Desktop — explorer, note header, Akashic panel, status bar |
| `Menus.dc.html` | Right-click menus, the move prompt, one notice |
| `SignedOut.dc.html` | Akashic panel — not signed in |
| `PhoneNote.dc.html` | Phone — a note |
| `PhoneFiles.dc.html` | Phone — files drawer |

## Legend (from the canvas notes)

```
Desktop (numbers on the artboard)
1  Status bar: overall state at a glance; click it to open the Akashic panel.
2  Explorer summary row: what is moving right now, without opening anything.
3  Akashic folders and files: their own icon and colour, a badge on every item: ✓ synced · ↻ syncing · % downloading · cloud outline = online only · people = shared · eye = view only. Hovering a folder swaps its badge for New note, New folder, Share and More.
4  Shared with me: other people's shares land here first; drag them anywhere. Invitations wait here with Accept / Decline.
5  Note header (top right of every note): who is in it now, this note's state, Share.
6  Akashic panel (right sidebar): transfers with progress, invitations, people, storage; account bar at the bottom (name, device, devices, settings, menu). Signed out, the panel is the sign-in page.
Settings keep only sign-in, server and device options.
```

```
Phone and iPad
Mobile Obsidian has no status bar, so the note header (top right) and the summary row at the top of the files drawer carry the state.
The Akashic panel opens from the ribbon menu and from the summary row.
Notifications: one per change of access, never one per file.
```

Owner ruling: no helper/explanatory text in any UI (see the design §7).
