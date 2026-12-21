# Tabla - Tab Manager

Tabla is a free, open-source tab and workspace manager for Chromium browsers (Chrome, Comet, Brave, Edge), modelled on Workona. Each browser window holds one Space; switching Spaces swaps the window's tabs, and every tab is saved on your computer first.

> **Status:** Phase 1 (the browser extension), Phase 2 (the Mac companion, on-device AI, search by meaning, the Kosha mirror and an MCP server for Claude Code) and Phase 3 (a sync and share server you host yourself, Google Drive sync, optional end-to-end encryption and share links) are built. The extension runs as an unpacked extension, the companion is built and signed on your own Mac, and the server is one Rust binary. Phase 4 adds an [iPhone companion](#the-iphone-companion) and a Share Extension. Both have run in Simulator.

## Screenshots

Taken from the running extension with made-up demo data.

| Home Tab, dark | Home Tab, light | Side panel width |
|---|---|---|
| ![Tabla's Home Tab in the dark Workona Slate theme: sidebar with Open and Spaces, and the Tabs card of the current space](docs/screenshots/home-populated-dark-1440.png) | ![The same screen in the light theme](docs/screenshots/home-populated-light-1440.png) | ![Tabla at 390 px, as it appears in the browser side panel](docs/screenshots/sidepanel-dark-390.png) |

Phase 2, from the running extension with a scripted stand-in for the Mac app, and from the companion's own `--shot` mode:

| Reorganize preview | Search by meaning | Settings, AI & Integrations |
|---|---|---|
| ![The reorganize preview: two proposed moves grouped by the existing space each tab would go to, each with a checkbox and a one-line reason](docs/screenshots/phase2/reorganize-ready-dark-1440.png) | ![Universal search finding a tab titled Lamport timestamps and HLC for the query distributed clock ordering, marked "by meaning", with a Hybrid badge](docs/screenshots/phase2/search-hybrid-dark-1440.png) | ![The AI & Integrations settings with the Mac app connected: Apple Intelligence, semantic search and native backups, folder sync off, and the Kosha section](docs/screenshots/phase2/settings-connected-dark-1440.png) |

| Companion menu bar | Approval for an MCP change | API keys |
|---|---|---|
| ![The Tabla Companion popover listing connected browsers, what this Mac can do, the last backup and folder sync](docs/screenshots/phase2/companion-popover.png) | ![The approval window: an MCP client wants to move tabs and archive a space, with a countdown and Approve and Decline buttons](docs/screenshots/phase2/companion-approval.png) | ![The API keys window, where optional Claude and Jev keys are saved to the Keychain](docs/screenshots/phase2/companion-api-keys.png) |

## What it does

- One Space per window. A pinned Home Tab at the far left of each window shows the Space's tabs; the browser side panel is available as an alternative.
- Switching keeps your tabs alive. The tabs you leave move to a minimized "Vault" window and return with scroll position, forms and audio intact. Recorded tabs and URLs are saved before they move, so closing that window still lets you reopen them from storage (unsaved in-page form drafts are lost if the Vault window itself is closed or evicted). A close-and-reopen mode is available in Settings.
- Unnamed windows are tracked too. A new window appears under Open as an unsaved session; if you close it without naming it, it waits under Unsaved.
- Search and commands in one overlay: `Alt+S` searches tabs and Spaces, `Ctrl/Cmd+K` opens the same overlay as a command palette (type `>`).
- History: up to 500 snapshots per Space, restore individual tabs, and undo any change for 7 days.
- Workona import: reads a `userData-*.json` export (Spaces, sections, archived Spaces, tabs) and offers a duplicate cleanup preview. Your Workona name and email are not imported.
- Work or Knowledge: mark a Space as an active project or as reference material. With a Kosha address and token saved in Settings, Knowledge Spaces are mirrored to your Kosha library: a tab you add shows up there, one you close in Tabla is archived there after the 8-second undo window, and nothing done in Kosha closes a tab here.
- Six themes, each with Dark and Light, plus your own colours and font, exportable as JSON.

With the Mac companion running (optional, macOS 26):

- Suggest a name for a Space, find tabs that belong in another Space, and reorganize a Space into the Spaces you already have. You see every proposed move and tick the ones you want; one Undo puts them all back for 7 days. Tabla never creates a Space for you.
- Spaces nobody has typed are sorted into Work or Knowledge in the background, one at a time, by Apple Intelligence on your Mac. This costs nothing and sends nothing off the Mac.
- Search by meaning: `Alt+S` also finds tabs whose titles share no word with what you typed. Without the companion, search is by keyword only.
- A second hourly backup in `~/Library/Application Support/Tabla/backups/`, and optional two-way sync through a folder you pick (or iCloud Drive). Off until you choose a folder.
- An MCP server, so Claude Code can list, search and organize your Spaces. A change touching more than 5 tabs, or one that closes tabs or archives or deletes a Space, waits for you to approve it in the Mac app.

Sync and sharing (optional, off until you set it up in Settings, Sync & Sharing):

- Sync between browsers through a Tabla server you run (`apps/sync-server`), with its address and access token. Edits made on two devices while apart are merged field by field; an empty or reset server never deletes anything on your device.
- Sync through Google Drive's hidden app folder, with an OAuth client ID you create in your own Google Cloud project. Built and tested against a stand-in for Drive; it has not been run against Google yet.
- End-to-end encryption, off by default. You choose a passphrase and get a recovery key once; from then on the server holds ciphertext only. A second device stays locked, changing nothing, until it is given the passphrase or the recovery key.
- Share a Space from its `⋮` menu. The Space is encrypted in your browser and the key is put after the `#` of the link, which a browser never sends to a server. Links expire after 30 days unless you choose otherwise, can require a passcode, and can be turned off in Settings. Whoever opens one sees the tabs decrypted in their own browser and can import them into Tabla with one click, or download a file to import later.

Without a Mac, you can save your own Anthropic or TypeSafe Jev key in Settings, AI & Integrations. A key is used only when you click an AI action; Jev can classify Spaces and suggest moves but cannot write names.

## The iPhone companion

Open `apps/ios/TablaIOS.xcodeproj` in Xcode and run the TablaApp scheme on an iPhone Simulator with iOS 26 or later. The project is checked in. If you edit `apps/ios/project.yml`, run `xcodegen generate` from that directory.

Create a Space, then share a page from Safari to Tabla. Choose the Space and tap Save. The Share Extension can save while Tabla is closed. When you next open Tabla, the page appears in that Space even if the sync server is offline.

| Spaces in Light mode | Spaces in Dark mode | Choose a Space | Offline after saving |
|---|---|---|---|
| <img src="docs/screenshots/ios/spaces-light.png" width="200" alt="Light Spaces list"> | <img src="docs/screenshots/ios/spaces-dark.png" width="200" alt="Dark Spaces list after sync"> | <img src="docs/screenshots/ios/share-picker.png" width="200" alt="Safari Share Extension picker"> | <img src="docs/screenshots/ios/offline.png" width="200" alt="Saved link count while offline"> |

In Settings, check the server address (default `https://tabla.pragnyalabs.com`), paste your sync token and tap **Save and test**. Tabla keeps the token in Keychain. If you enabled encryption on desktop, unlock with your passphrase or recovery key. Use desktop to turn encryption on or off. When desktop turns it off, the iPhone stops sending and asks you to confirm in Settings before it syncs readable copies. An encrypted library stays tied to its server; if that server is gone, **Remove library from this iPhone** in Settings clears it. For optional folder sync, select the same iCloud Drive folder on both devices.

To preview a Tabla share, share the complete link to Tabla and open the app, or choose **Open share link** in Settings. Anyone with the full link has its decryption key. Send any passcode separately.

Run `swift test --package-path packages/tabla-swift` for the shared library. To repeat the offline test, use a dedicated booted iPhone Simulator with Safari set up and no Tabla installation. Run `bash apps/ios/test-offline.sh <UDID>` from the repository root with Xcode and Rust installed and port 18746 free. The script runs a local server, leaves the test library on the Simulator and prints the directory containing its screenshots and logs.

## Status

Checked in this repository:

- 518 unit tests (`pnpm test`: 63 schema + 455 extension, plus one that runs only against a real Kosha server named in `KOSHA_LIVE_URL`) run the engine against an in-memory browser: first run, browser restart and extension reload recovery, window close and whole-browser quit, both switch modes, the tab-loss guard, undo, snapshots, import, backup and search; for Phase 2, the chunked bridge client, a change from another device arriving in a Space that is open, the Kosha mirror's rules, which AI provider may do what, and that a key is never saved without the site permission; and, for Phase 3, two devices converging through an in-memory copy of the server's rules, edits and merges that land while a push is in flight, rejected and oversized items, retries, a locked device, an interrupted encryption switch, Google Drive with two devices, share creation and import, and which page may ask the extension for what.
- 27 Rust tests (`cargo test` in `apps/sync-server`): refusing to start without a valid token hash, the bearer token on every private route, push and pull, conflicts, concurrent writers, the 1 MiB and 6 MiB limits, share expiry, revoke and passcode, the per-address limit on passcode tries, and that no public route can reach synced data.
- 167 Swift tests (67 in `apps/macos-companion` and 100 in `packages/tabla-swift`, including four checks that run only against a local server and one opt-in timing check at full library size): the same golden fixtures and clock vectors as the TypeScript side, a 5 MB library sent through the real `tabla-bridge` binary with a disconnect in the middle, two browser profiles kept apart, folder sync between two devices, the 14-day backup retention, prompt sizing and the on-device model's error cases, hybrid search ranking, and every MCP tool and approval state over the socket and over stdio.
- 25 tests (`pnpm test:e2e`) drive the built extension in Chromium: adoption, 40-tab switches in both modes, a real browser restart, backup and restore into a new profile, the keyboard palette and the themes; the Phase 2 screens against a scripted Native Messaging host; one against the real bridge and companion (a 5 MB library verified by checksum, a change over 1 MiB coming back, and the companion being stopped and started again); and three against the real sync server running on the same machine (two browser profiles syncing, encryption switched on from Settings, a share link created, opened, imported with one click and revoked, the passcode and its limit, and the file fallback in a browser without Tabla). The companion test is skipped when the Swift binaries have not been built, and the server tests when the server has not been built.
- Measured in Chromium on an Apple Silicon Mac with 608 Spaces and 6,729 tabs: import 0.28–0.39 s, search open to first result 56–96 ms, warm search p95 3.2–7.3 ms, sidebar scroll 60–61 fps. A 40-tab to 40-tab switch takes about 0.9 s, including a 0.4 s settle.
- On-device AI, measured on the same Mac (macOS 26.7): naming a 60-tab Space 3.3 s, Work or Knowledge 0.8–1.0 s, proposing a reorganization of 60 tabs 23–26 s. Cost: none.

Not yet verified in live hardware: the side panel inside Chrome's real panel frame, Split View restoration on Chrome 155+ (covered on fake browser only), and browser-level shortcuts on a real Comet keyboard. For Phase 3: the server behind nginx and Cloudflare on a public address, Google Drive against Google itself, and the browser's permission prompt for a server's site (the browser tests load a copy of the extension that already has permission for `localhost`). For Phase 2: the companion installed in `/Applications` and signed with a Developer ID, the browser's permission prompt when a key is saved (a test browser cannot click it), the approval window clicked by hand, iCloud Drive as the sync folder, and a real Kosha server, which must first be updated to accept `source: "tabla"` (until then Settings shows "This Kosha server does not accept Tabla yet").

## Quick start

Needs Node 24 and pnpm.

```bash
pnpm install
pnpm build          # writes apps/extension/.output/chrome-mv3
```

Open `chrome://extensions`, turn on Developer mode, choose "Load unpacked" and pick `apps/extension/.output/chrome-mv3`. Tabla opens a tab that offers to adopt the windows you already have open; nothing changes in them until you accept.

### The Mac companion (optional)

Needs macOS 26 and Xcode 27 (Swift 6.2 or later).

```bash
cd apps/macos-companion
swift test                          # the Swift tests, including a 5 MB sync through the real bridge
packaging/package_app.sh --launch   # builds, signs and installs /Applications/Tabla Companion.app
```

The script signs with your Developer ID Application certificate when the login keychain has one (macOS may ask you to allow `codesign` to use it), and ad hoc otherwise. It registers the app as a Native Messaging host for Comet, Chrome and Brave, for the extension id that follows from the key in `apps/extension/wxt.config.ts`, and prints the command that adds Tabla to Claude Code:

```bash
claude mcp add tabla -- "/Applications/Tabla Companion.app/Contents/MacOS/tabla-mcp"
```

Restart the browser after installing. Settings, AI & Integrations then shows the Mac app as connected. To check the companion without clicking through it: `TablaCompanion --status`, `--dump`, `--shot <folder>` (screenshots with demo data) and `--smoke-ai` (runs the on-device model on made-up tabs).

### The sync and share server (optional)

Needs Rust 1.85 or later. The server is one binary with SQLite compiled in; it listens on `127.0.0.1` only and is meant to sit behind a reverse proxy that sets `X-Real-IP`.

```bash
cd apps/sync-server
cargo test
TOKEN=$(openssl rand -base64 32)                                   # keep this: it goes into Tabla's Settings
export TABLA_AUTH_TOKEN_HASH=$(printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1)
PORT=8070 DATABASE_URL=sqlite://data/tabla.db PUBLIC_BASE_URL=http://localhost:8070 cargo run --release
```

The server stores only the SHA-256 of the token and refuses to start without one. In Tabla, open Settings, Sync & Sharing, enter the server's address and the token, and press Save and test. `deploy/` holds a systemd unit, an example `.env`, and a Dockerfile that builds the Linux x86_64 binary on your own machine. Behind nginx, set `client_max_body_size 6m;` for the site: the server takes request bodies up to 6 MiB.

```bash
pnpm test           # unit tests, both packages
pnpm typecheck
pnpm --filter extension exec playwright install chromium   # once, for the browser tests (add --with-deps on Linux)
pnpm test:e2e       # builds, then runs the browser tests in a throwaway profile
pnpm --filter extension dev   # rebuild on change
```

Default shortcuts: `Alt+S` search, `Alt+A` switch Space, `Alt+N` new Space, `Alt+D` (Mac) or `Alt+T` (Windows, Linux) move the current tab. Change them at `chrome://extensions/shortcuts` or in Settings.

## Local backups

Tabla writes a backup of your Spaces to your Downloads folder every hour:

```
Downloads/Tabla/<profile label>-<8-character id>/
  latest.json        the newest backup
  2026-12-19.json    one per day, 14 days kept
```

Each browser profile has its own folder. Settings, Backups and import shows the exact path and lets you restore from a file.

**If you uninstalled Tabla:** your backups were kept. Uninstalling removes the extension's own storage, not these files. The address bar of the page you landed on ends in `?dir=Tabla/...`; that is your backup folder inside Downloads. To get your Spaces back, install Tabla again and choose Settings, Backups and import, "Restore from a Tabla backup", then pick `latest.json`.

If Chrome is set to "Ask where to save each file before downloading", the hourly backup pauses and Tabla shows a notice with a "Back up now" button.

## Repository layout

```
packages/shared-schema/   data contracts shared with later phases: entities, HLC merge,
                          URL keys, themes, sync, share, bridge and Kosha envelopes
apps/extension/
  entrypoints/            service worker, Home Tab, side panel, Vault page, offscreen helper
  src/engine/             switch engine, recovery, autosave, Home Tab guard
  src/storage/            IndexedDB, undo journal, snapshots, backup
  src/importer/           Workona import and duplicate detection
  src/search/             MiniSearch index with local frecency
  src/ui/                 the shared React app
  src/bridge/             chunked Native Messaging client for the Mac companion
  src/ai/                 optional Claude and Jev clients, and which provider can do what
  src/kosha/              the one-way Tabla to Kosha mirror
  src/sync/               sync engine, server and Google Drive adapters, encryption, share links
  tests/                  fake browser, unit tests, Playwright tests
apps/ios/                 SwiftUI iPhone app, Share Extension and Simulator tests
packages/tabla-swift/     SwiftPM package shared by iOS and macOS
  Sources/TablaIntake/    App Group queue and Space index
  Sources/TablaSync/      local library, server sync, encryption and share links
  Sources/TablaCore/      Swift mirror of shared-schema: entities, HLC merge, bridge frames, folder sync
apps/macos-companion/     SwiftPM package (macOS 26)
  Sources/TablaAI/        Apple Intelligence, hybrid search, clustering, Claude and Jev clients, Keychain
  Sources/TablaRuntime/   socket server, per-profile libraries, folder sync, backups, MCP approval gate
  Sources/TablaCompanion/ the menu bar app and its command-line test modes
  Sources/tabla-bridge/   the Native Messaging host the browser starts
  Sources/tabla-mcp/      the MCP server Claude Code starts
  packaging/              Info.plist and the build, sign and install script
apps/sync-server/         Rust (axum, SQLite): sync, share storage and the public share page
  src/routes/             sync push and pull, share management, the public share API and page
  templates/              the share page: HTML, CSS and the script that decrypts in the browser
  deploy/                 systemd unit, example .env, Dockerfile for the Linux build
tests/fixtures/           synthetic Workona export, golden contract files (checked in TypeScript, Swift and Rust), scale generator
docs/                     architecture, research and design notes
```

## Data

Everything stays in the browser profile (IndexedDB) and in the backup files above. There is no account. Out of the box the extension asks for no site access and makes no network request.

It reaches the network only for what you set up in Settings (AI & Integrations, and Sync & Sharing), and the browser asks your permission for that one site when you save it:

- your Tabla server or your Google Drive app folder, for sync: every Space and tab, readable by that server unless you turn on end-to-end encryption, in which case it receives ciphertext and only ids, clocks and deleted-or-not stay readable;
- your Tabla server, for a share link: the encrypted Space. The server cannot read it, and the share page loads nothing from any other site;

- your Kosha server, for Knowledge Spaces: tab titles and addresses of those Spaces;
- `api.anthropic.com` or `api.typesafe.ai`, with your own key: titles and addresses (without query strings) of the Space you clicked an AI action on, at that moment only.

Keys and tokens are kept in this browser profile's own storage; they are never written to a backup, a sync item or a log. The encryption key is stored in a form the browser can use but not export. A Tabla share link loses its key before anything is stored or sent, on the built-in share host and on your own server's; when you first point Tabla at your own server, links to it that were saved earlier are cleaned once (daily backup files written before that day keep what they had until they age out after 14 days).

The Mac companion keeps a copy of each browser profile's library in `~/Library/Application Support/Tabla/`, one file per profile, and sends nothing anywhere unless you save a Claude or Jev key in its API keys window (kept in your Keychain). Apple Intelligence and the embeddings used for search run on the Mac.

## Credits and licence

MIT, see [LICENSE](LICENSE). The interface follows Workona's layout. Engineering lessons came from the MIT-licensed `arsprengel/open-workspaces`, `hgurb/TABLA-Tab-Session-Manager` and `caijinyc/pin-tabs`, re-implemented here without copying code; see [docs/research/05-oss-implementation-audit.md](docs/research/05-oss-implementation-audit.md). Icons use Lucide geometry (ISC). Fonts are Inter, IBM Plex and JetBrains Mono (SIL OFL).
