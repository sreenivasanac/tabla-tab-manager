# Tabla - Tab Manager

Tabla is a free, open-source tab and workspace manager for Chromium browsers (Chrome, Comet, Brave, Edge), modelled on Workona. Each browser window holds one Space; switching Spaces swaps the window's tabs, and every tab is saved on your computer first.

> **Status:** Phase 1 (the browser extension) is built and runs as an unpacked extension. The Mac companion, AI features, sync server and iPhone app are later phases and are not in this repository yet.

## Screenshots

Taken from the running extension with made-up demo data.

| Home Tab, dark | Home Tab, light | Side panel width |
|---|---|---|
| ![Tabla's Home Tab in the dark Workona Slate theme: sidebar with Open and Spaces, and the Tabs card of the current space](docs/screenshots/home-populated-dark-1440.png) | ![The same screen in the light theme](docs/screenshots/home-populated-light-1440.png) | ![Tabla at 390 px, as it appears in the browser side panel](docs/screenshots/sidepanel-dark-390.png) |

## What it does

- One Space per window. A pinned Home Tab at the far left of each window shows the Space's tabs; the browser side panel is available as an alternative.
- Switching keeps your tabs alive. The tabs you leave move to a minimized "Vault" window and return with scroll position, forms and audio intact. Recorded tabs and URLs are saved before they move, so closing that window still lets you reopen them from storage (unsaved in-page form drafts are lost if the Vault window itself is closed or evicted). A close-and-reopen mode is available in Settings.
- Unnamed windows are tracked too. A new window appears under Open as an unsaved session; if you close it without naming it, it waits under Unsaved.
- Search and commands in one overlay: `Alt+S` searches tabs and Spaces, `Ctrl/Cmd+K` opens the same overlay as a command palette (type `>`).
- History: up to 500 snapshots per Space, restore individual tabs, and undo any change for 7 days.
- Workona import: reads a `userData-*.json` export (Spaces, sections, archived Spaces, tabs) and offers a duplicate cleanup preview. Your Workona name and email are not imported.
- Work or Knowledge: mark a Space as an active project or as reference material. Mirroring Knowledge Spaces to a Kosha library arrives in Phase 2.
- Six themes, each with Dark and Light, plus your own colours and font, exportable as JSON.

## Status

Checked in this repository:

- 232 unit tests (`pnpm test`: 42 schema + 190 extension) run the engine against an in-memory browser: first run, browser restart and extension reload recovery, window close and whole-browser quit, both switch modes, the tab-loss guard, undo, snapshots, import, backup and search.
- 19 tests (`pnpm test:e2e`) drive the built extension in Chromium: adoption, 40-tab switches in both modes, a real browser restart, backup and restore into a new profile, the keyboard palette and the themes.
- Measured in Chromium on an Apple Silicon Mac with 608 Spaces and 6,729 tabs: import 0.28–0.39 s, search open to first result 56–96 ms, warm search p95 3.2–7.3 ms, sidebar scroll 60–61 fps. A 40-tab to 40-tab switch takes about 0.9 s, including a 0.4 s settle.

Not yet verified in live hardware: the side panel inside Chrome's real panel frame, Split View restoration on Chrome 155+ (covered on fake browser only), and browser-level shortcuts on a real Comet keyboard.

## Quick start

Needs Node 24 and pnpm.

```bash
pnpm install
pnpm build          # writes apps/extension/.output/chrome-mv3
```

Open `chrome://extensions`, turn on Developer mode, choose "Load unpacked" and pick `apps/extension/.output/chrome-mv3`. Tabla opens a tab that offers to adopt the windows you already have open; nothing changes in them until you accept.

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
  tests/                  fake browser, unit tests, Playwright tests
tests/fixtures/           synthetic Workona export, golden contract files, scale generator
docs/                     architecture, research and design notes
```

## Data

Everything stays in the browser profile (IndexedDB) and in the backup files above. The extension makes no network requests and has no account.

## Credits and licence

MIT, see [LICENSE](LICENSE). The interface follows Workona's layout. Engineering lessons came from the MIT-licensed `arsprengel/open-workspaces`, `hgurb/TABLA-Tab-Session-Manager` and `caijinyc/pin-tabs`, re-implemented here without copying code; see [docs/research/05-oss-implementation-audit.md](docs/research/05-oss-implementation-audit.md). Icons use Lucide geometry (ISC). Fonts are Inter, IBM Plex and JetBrains Mono (SIL OFL).
