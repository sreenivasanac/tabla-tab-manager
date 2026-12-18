# 00 — Stage 0 Research Synthesis for Tabla - Tab Manager

Compiled 2026-12-17 from four Stage 0 research reports:
- [01-workona-web-docs-changelog.md](01-workona-web-docs-changelog.md) — Workona public website, help docs, guides, store listings & reconstructed changelog (2018–2026-10)
- [02-reddit-and-oss-landscape.md](02-reddit-and-oss-landscape.md) — `r/Workona` deep dive, 16 tab-loss failure post-mortems, and open-source MV3 workspace architecture (`open-workspaces`, `TabSlate`, `pin-tabs`, `Tabee`, `abookmark`, `SpaceTab`, `Tabverse`, `Tab-Session-Manager`)
- [03-workona-videos-keyframes.md](03-workona-videos-keyframes.md) — 18 Workona & third-party walkthrough videos analyzed via transcripts + extracted UI keyframes (2018–2026-01)
- [04-comet-live-workona-audit.md](04-comet-live-workona-audit.md) — Workona v3.1.35 extension manifest/code audit + formal sanitized schema & scale audit of a real 608-Space / 6,729-tab export (plus live Comet pass status)

---

## 1. Strategic Positioning: Why Tabla Exists

Workona invented the modern browser Space model (2018–2022) and earned 100K+ users, but three structural gaps define its 2025–2026 state:
1. **Focus shifted to team SaaS bloat:** Workona now marks Tab Management "optional" in its own setup guide and invests in Teams, Tasks, Notes, Space Templates, Doc Templates, and Zapier/CRM Automations (`⚡` paywall badges across menus).
2. **Thin network-bound shell:** Workona v3.1.35 loads its sidebar, workspace view, search, and settings from `workona.com` inside a pinned tab in every window, causing cold-start lag at scale and lockouts when offline, logged out, or hit by the 5-Space free-tier limit.
3. **Tab-loss & hidden-window bugs:** Analysis of `r/Workona` and store reviews exposes 7 concrete tab-loss failure modes (2.22★ average on data-loss reviews), Dock/Alt+Tab clutter from the minimized "Hidden Tabs" window, and dropped Chrome tab groups / pinned state.

**Tabla's winning wedge:** Local-first, sub-frame fast, indestructible tab/Space storage (600+ Spaces & 7,000+ tabs out of the box), native Chromium Side Panel + optional New Tab / Pinned Tab, rich per-tab status cues Workona lacks, AI-native local intelligence (Apple Intelligence + TypeSafe Jev System-1 + BYO LLM keys + Claude Code MCP), hybrid keyword + semantic search, lossless export/import, and optional self-hosted Hetzner / Google Drive / iCloud / local folder sync.

---

## 2. Feature Parity & Differentiation Matrix

### 2.1 Must-Have Core (Workona Parity + Modernized)
- **Window ↔ Space model:** One active Space per window (switch swaps open tabs in place without losing state) + `⌘`-click (or setting) to open a Space in an additional window; `Opt+W` closes Space (autosave + close tabs); temporary "Unsaved session" (`Opt+N`) promotable to a named Space (`domain + N` fallback label).
- **Sidebar & Space Groups:** Collapsible Space Groups (Workona's "sections"), Space color palette (`red`, `purple`, `orange`, `green`, `magenta`, `teal`, `blue`, plus neutral/auto), **Open Spaces grouped at top of sidebar by default** (configurable in Settings), **configurable link counts per Space**, hover tab-preview popover with 1-click background tab close, drag-and-drop tabs onto `"Drop here to create a new Space"` zone, Archive/Unarchive (free, never paywalled).
- **Main Space Pane (Tabs + Saved Resources):**
  - Clean two-column (on wide screens) or stacked (in Side Panel) view: **Open Tabs** and **Saved Resources** — **no Notes, Tasks, Chat, Templates, Properties, or Connected Apps clutter**.
  - **Tabs list:** Checkbox multi-select toolbar ("N tabs selected" → Move / Suspend / Save / Close), drag handle `⋮⋮` + 4 hover icons (`→` Move, `🔖` Save as resource, `✕` Close, plus copy link — dropping Workona's Slack/Email "Send" button), row right-click accelerators, `⋮` menu (Copy all, Sort alphabetically/by domain, Select…, Move all, Save all, Suspend all, Reload all, Close duplicate tabs, Close all), Move popover with type-ahead Space picker + `"Move a copy"` + bottom-left **Undo toast**, autosave status indicator (`Unsaved changes` → `Autosaving` → `All tabs saved`).
  - **Saved Resources:** Named Resource Sections (`+ Resource section`, inline rename + optional description, collapse/expand, drag reorder, move across Spaces), `Open all` / `Close all` / `Open only` (replace current Space tabs with section links), auto-rename option when page title updates (only if user hasn't set a custom title), live `- open` + blue left-bar sync between Resources and Open Tabs, click to focus existing tab vs `⌘`-click to open a second copy.
- **UI Host Options (Configurable):** Native Chrome **Side Panel** (default — zero pinned-tab tax), optional **New Tab** override (Spaces + Universal Search + optional clock/background toggle), and optional **Pinned Home Tab** mode for users wanting exact Workona muscle memory.
- **Universal Search (`⌥S`) & Quick Space Switcher (`⌥A`):**
  - Centred command/search modal (`⌥S`) + inline top bar, searching Open Tabs, Saved Resources, Closed/Snapshot Tabs, Browser History, and Archived Spaces.
  - Empty query = MRU tab list across all Spaces; `⌥A` then `Return` toggles the two most recent tabs across Spaces.
  - Every result shows a **Space-colored pill** + `- open` badge; `Return` focuses existing tab (switching Space if needed); `⌘Return` opens a new copy in current Space; filter chips (`tabs ×`, `saved ×`, `history ×`, `archived ×`).
- **Tab Suspender (Native Discard):**
  - Built directly on Chrome's native `chrome.tabs.discard(tabId)` — **never** placeholder URLs (survives uninstall, preserves real URL/title/favicon/export).
  - Auto-suspend triggers: keep N most recent tabs active (default **25**) OR elapsed idle time (configurable options e.g. 5m, 15m, 30m, 1h, 4h, 24h), plus optional "Pre-suspend tabs when reopening a closed Space".
  - Exclusions: active tab, audible/PiP tabs, pinned tabs (configurable, ON by default), unsaved-form heuristic or per-tab "Keep running" flag, exact URL & domain exclusion lists.
- **Session History & Backup Restore ("Previously Open"):**
  - Continuous autosave + delta snapshots retaining **at least the last 200–500 configurations** per Space (plus global cross-space timeline), stored locally forever (not gated by 90-day cloud retention).
  - Visible `⟲ History` popover (`◀◀ older` / `▶▶ newer`) improved over Workona with **per-tab checkboxes** for selective restore and **diff highlights** ("closed since this snapshot").

### 2.2 High-Impact Improvements Over Workona (From Videos, Export & Reddit)
1. **Per-tab live status cues:** Workona's list makes suspended, pinned, audio, and duplicate tabs look identical. Tabla shows quiet, scannable glyphs/badges: dimmed/⏸ for discarded tabs, 🔊 for audible, 📌 for pinned, and duplicate indicators + **count & preview modal before closing duplicates** (export audit saw 189 intra-Space duplicates and 1 URL open across 79 Spaces!).
2. **Real-world scale virtualization:** Export benchmark proved 276 active + 332 archived Spaces (608 total, max 73 in one group) and 6,729 tabs/resources. Sidebar, Space list, and Search must use virtualized rendering + in-memory indexed search (<10 ms latency).
3. **Window naming & Dock hygiene:** Eliminate Workona's confusing "7 hidden tabs" Dock/Alt+Tab window by preferring native discard + indexed snapshot recreation or hidden collapsed tab groups (configurable); optionally label windows when supported.
4. **AI-Native (Local-First $0 + Optional Cloud):**
   - **Apple Intelligence (`FoundationModels` on macOS 26 via Swift Companion):** Auto-naming Spaces, suggesting Space names when saving an "Unsaved" window, suggesting auto-moving misplaced tabs to a matching Space (confidence badge + undoable 1-click apply), AI self-organization proposals.
   - **Hybrid Search:** Keyword search (MiniSearch/BM25) + local semantic embeddings via reciprocal rank fusion (RRF).
   - **TypeSafe Jev (System-1 fast classifier) & BYO LLM keys:** Optional fast cloud classification following `~/SoftwareProjects/shoulder-angel`'s Jev client and `~/SoftwareProjects/constella`'s clustering-then-label cost controls.
   - **MCP Server (`tabla-mcp`):** Lets Claude Code read, search, propose moves, create/organize Spaces, and restore snapshots with an undoable safety journal.
5. **Sync, Backup & Google Drive-Style Sharing:**
   - **Indestructible local persistence + local machine folder/JSON auto-backup** ALWAYS active.
   - Configurable sync backends: Self-hosted Rust server (`tabla.pragnyalabs.com` with bearer-token auth), iCloud Drive folder bridge, Google Drive `appDataFolder` OAuth (with optional AES-256-GCM E2E encryption).
   - **Google Drive-style Read-Only Space Sharing (`/s/<token>`):** Share one Space or a list of Spaces via unguessable link (optional passcode, optional expiry TTL, revocable), clean responsive web preview + 1-click Import into Tabla.
   - **iPhone Companion (Phase 4):** Offline-first SwiftUI app synced to self-hosted server / iCloud Drive + Share Extension.

### 2.3 Explicitly Out of Scope (Keep Tabla Clean)
Do **not** build: Automations, Space Templates, Doc Templates, Auto-create app content / auto-create spaces, Notes, Tasks / My Tasks, Chat (Slack), Team management / Clients / Presence, Connected Apps / Plugins / Default Apps, Space custom property fields, or Split View for Notes/Tasks.

---

## 3. Complete Workona Keyboard Shortcuts Reference

Chrome allows at most **4 suggested default `commands`** in `manifest.json` (`04` verified Workona v3.1.35's manifest). Remaining commands are registered without suggested keys (or bound in-app / documented for `chrome://extensions/shortcuts`):

| Scope | Action | macOS Default | Windows/Linux | Workona Manifest Command / Notes |
|---|---|---|---|---|
| Global | Universal Search | `⌥S` | `Alt+S` | `switch` (suggested default #1) |
| Global | Quick Space Switcher (`⌥A` then `Return` = last tab) | `⌥A` | `Alt+A` | `manager` (suggested default #2) |
| Global | New Space / Temporary Session | `⌥N` | `Alt+N` | `new` (suggested default #3) |
| Global | Save or Move Current Tab (popup) | `⌥D` | `Alt+D` (manifest uses `Alt+T` on Win) | `_execute_action` (suggested default #4) |
| Global | Close Current Space | `⌥W` | `Alt+W` | `close` (user-assignable or in-app shortcut) |
| Global | Open Tabla Manager | *(user-bound / optional)* | — | `open-manager` |
| Global | Suspend Current Tab | *(user-bound / optional)* | — | Tabla addition |
| In-App (Search) | Jump to existing tab / switch Space | `Return` | `Enter` | Default selection action |
| In-App (Search) | Open a new copy in current Space | `⌘Return` | `Ctrl+Enter` | Secondary action |
| In-App (Search) | Focus search bar (New Tab) | `Tab` | `Tab` | — |
| In-App (Tabs) | Save selected tab(s) as Resource | `D` | `D` | Single-key accelerator |
| In-App (Tabs) | Move selected tab(s) to Space | `→` | `→` | Single-key accelerator |
| In-App (Tabs) | Close selected tab(s) | `Delete` / `Backspace` | `Delete` / `Backspace` | Single-key accelerator |
| In-App (Tabs) | Copy tab link(s) | `⌘C` | `Ctrl+C` | Single-key / standard |
| In-App (Resources) | Delete selected resource(s) | `⌘Delete` | `Ctrl+Backspace` | — |
| In-App (Selection) | Range / toggle multiselect | `Shift`-click / `⌘`-click | `Shift`-click / `Ctrl`-click | — |
| In-App (Sidebar/Res) | Open Space in new window / open duplicate copy | `⌘`-click | `Ctrl`-click | — |

*(Note: Keep `⌥S / ⌥A / ⌥N / ⌥D` as exact Workona defaults per user instruction, and make all shortcuts visible in an in-app Shortcuts reference modal with 1-click link to `chrome://extensions/shortcuts` and optional macOS companion global/non-Option bindings for users who type diacritics.)*

---

## 4. The 10 "Never Lose Saved Tabs" Data-Safety Guarantees

Synthesized from the 16 `r/Workona` / store data-loss post-mortems (`02` §A3) and `open-workspaces` / `TabSlate` engineering lessons:

1. **Non-destructive First Run:** On install, take a full read-only snapshot of all existing windows, tabs, pinned tabs, and Chrome tab groups before modifying anything. Window → Space adoption is explicit/opt-in (with 7-day 1-click undo).
2. **Startup & Crash-Restore Quiet Period:** Detect `runtime.onStartup` + `storage.session` marker; let Chromium finish restoring windows/sessions first; freeze destructive writes during startup until tab churn settles (e.g., 3–5 s quiet), and **never** race Chrome's crash restorer.
3. **URL-Multiset Fingerprint Re-binding:** Because Chrome `windowId`s change on restart, re-bind restored windows to open Spaces by normalized URL-multiset + pinned/group signature rather than `windowId`. Service worker tracks **all** windows regardless of whether any Tabla UI tab/panel is open.
4. **Serialized Switch Mutex + Operation Fencing:** Execute at most one Space switch at a time (collapsing rapid queued clicks to the latest intent). Write an `opId` fence to memory + `storage.session` before mutating tabs, ignore Chrome events emitted by our own `opId` until a 300–500 ms settle window clears, and match tabs by Tabla's stable internal IDs, never array indices.
5. **Create-Before-Close + `isWindowClosing` Guard:** Create target Space's tabs (and anchor/empty-window guard) before closing outgoing tabs. Never treat `tabs.onRemoved` with `removeInfo.isWindowClosing === true` as user tab deletion.
6. **Write-Ahead Intent Journal (WAL):** Persist switch/close/delete intent + pre-operation snapshot to IndexedDB *before* performing Chrome tab mutations so MV3 30s service-worker sleep/crash recovers cleanly on next wake.
7. **Append-Only Delta Snapshots + Mass-Shrink Guard:** Keep 200–500 snapshots per Space. Any save shrinking a Space by ≥30% (or >20 tabs) without an explicit user bulk-close/close-space action flags a warning and preserves the prior snapshot one click away.
8. **Native `chrome.tabs.discard` Only:** Never rewrite URLs into placeholder pages (`suspended.html?url=...` or web redirect URLs). Native discard preserves real URL, title, favicon, history, and survives extension uninstall.
9. **First-Class Pinned, Group, Audio & Split View State:** Save and restore Chrome `tabGroups` metadata (title, color, collapsed, tab membership) atomically; keep window-scoped pinned tabs across Space switches (with optional space-scoped pins); park audible/PiP/`keepRunning` tabs cleanly instead of killing active calls/media.
10. **Local-First Truth + Never-Clobber Sync:** IndexedDB (`unlimitedStorage` + `navigator.storage.persist()`) is always authoritative locally. Because uninstalling a Chrome extension wipes IndexedDB and `storage.local`, Tabla pairs IndexedDB with **automatic external local JSON backups** (File System Access API folder or `chrome.downloads` / macOS companion). Remote sync uses per-entity revision + permanent tombstones (`state: 2`), never overwrites local state on empty/partial remote responses, and merges on first device link.

---

## 5. Workona JSON Export & Real-World Scale Spec

From `04` Part B (real power-user export):
- **Scale benchmark to test & profile against:** **20 Space Groups** (2–73 Spaces/group), **276 active Spaces** (5,209 open tabs, max 78/Space; 100 active resources), **332 archived Spaces** (1,520 tabs; 522 resources, max 347 in one Space) = **608 Spaces / 7,351 total links**.
- **Importer rules:**
  - Lenient JSON validation (accept extra keys; require only `url` on links).
  - Never import, store, or log the `User` PII block or raw export filename (contains `userId`).
  - Preserve Space Group hierarchy for `Workspaces` and map the 7 Workona color tokens (`red`, `purple`, `orange`, `green`, `magenta`, `teal`, `blue`; fallback unknown/absent to neutral).
  - Import `Archived Workspaces` as `archived: true` (skip 158+ completely empty archived Spaces by default behind a toggle).
  - Drop Workona's own app URLs (`workona.com/0/...`), ignore empty placeholder `Notes`, optionally stash `Tasks` only in import metadata if non-empty without polluting Space UI, warn cleanly on `file://` and `chrome://` schemes, reject `javascript:`/`data:`.
  - Keep intra-Space duplicates (189 observed across 99 Spaces) on import to avoid silent data loss, index `normalizedUrl`, and offer a **1-click post-import Duplicate Cleanup preview**.
  - Support Unicode/emoji/CJK titles (180+ emoji, 978 non-ASCII), up to 503-char titles, 2,048-char URLs, and fallback domain labels when `title === url`.

---

## 6. Live Comet Inspection Findings & Remaining Gap

As documented in [04-comet-live-workona-audit.md § Live Comet Pass Results](04-comet-live-workona-audit.md#live-comet-pass-results), a bounded read-only pass via `claude --chrome` partially observed Workona live in Comet before Workona's extension claimed the tab out of the agent's tab group (~1–2s):
- **Confirmed behaviors:** Dark theme shell with centered top search (`Search across spaces & apps`) + `CREATE` button; left `Spaces` header + `+` over a flat Space list that painted in <1s; Settings opens as a centered overlay modal over the live sidebar (`Account`, `Chrome` › `Chrome extensions / Tab management / Tab suspension / Mobile apps`, `Apps`, `Spaces`, `Templates`).
- **Two concrete pitfalls Tabla must avoid:**
  1. **Forced tab hijacking:** Workona's background script forcibly claims and pulls its own app tab out of user/agent tab groups. Tabla must never relocate tabs out of user tab groups uninvited.
  2. **Context-locked Settings:** Opening `/0/settings/tabs` outside an active Space hid all toggles behind an `"Open a space to get started"` empty state. Tabla's Settings must always be directly editable regardless of window/Space state.
- **Remaining gap:** Steps A2–A3 and A5 (live Space tab list, `Alt+S` modal, Backup history popover) were not observed directly via `claude-in-chrome`, though all three are thoroughly covered by the 2025–2026 UI keyframes in `03`, Workona v3.1.35's local `manifest.json`/`background.js`, docs in `01`, `r/Workona` in `02`, and the 608-Space real export schema in `04`.
