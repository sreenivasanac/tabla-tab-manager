# Tabla - Tab Manager: Master Architecture & Product Design Plan (v1.1 — Revised)

**Date:** 2026-12-18  
**Repository:** `sreenivasanac/tabla-tab-manager` (public, MIT)  
**Target Self-Hosted Server:** `https://tabla.pragnyalabs.com` (Hetzner `cx33`, Ubuntu 24.04.4 LTS)  
**Primary Browsers:** Recent Chromium 130+ (Comet / Chromium 158, Chrome, Brave, Edge)  
**Grounded in:** `docs/research/00-synthesis.md` through `05-oss-implementation-audit.md`, `docs/OVERNIGHT_DECISIONS.md`, `PRODUCT.md`, `~/.agents/projects/tabla-tab-manager/preferences.md` & `knowledge.md`.

---

## 0. v1.1 Revisions Applied (Owner Decisions + 5-Repo OSS Implementation Audit)

Replaces Run 1's autopilot defaults where the owner overrode them on 2026-12-18, and folds in the 28 clean-room hardening rules from [05-oss-implementation-audit.md](research/05-oss-implementation-audit.md):

1. **UI Host — Pinned Home Tab Default + Opt-In Side Panel (`§4`, `§7.1`, `§8`):** Far-left pinned Home Tab (`home.html`) at index 0 per normal non-incognito window is the **default** (Workona muscle memory: colored Space letter-badge favicon, wide 3-pane workspace, `tab.frozen`/discarded reload, duplicate-pin cleanup for Chromium forks). Chrome Side Panel (`sidepanel.html`) is a clean **opt-in Settings toggle** mounting the identical `<TablaApp />` React root and `SwRpc` (~95% shared UI code; single `hostMode: 'homeTab' | 'sidePanel'` setting).
2. **Space Switch Engine — Minimized Vault Window Default + Opt-In Close-on-Switch (`§1`, `§4`, `§7.3`):**
   - `switchMode: 'vault'` (**default**): One minimized Vault window (`vault.html` pinned sentinel tab at index 0 titled `"Tabla — Hidden Tabs (Safe to Close)"`). Outgoing tabs move into the Vault via `chrome.tabs.move` (instant <50 ms switch back, preserving scroll, form drafts, and audio) and move back out on return with `tabGroups` re-asserted. **Safety guarantee:** IndexedDB persists Space state *before* moving to the Vault — closing the Vault window in macOS Dock causes **zero data loss** (Space switches to closed-in-RAM and restores cleanly from IndexedDB). Flags spaces playing audio in the Vault (`🔊` badge + hover-mute). *(Tab Suspender automation is removed/deferred for v1 — see item 9.)*
   - `switchMode: 'close'` (**opt-in**): Reuses the exact `closeSpace` + `materializeSpace` code path already built for explicit `×` Close Space and browser-restart restore, plus a collapsed parked tab group (invisible marker + 5-min sound grace + `autoDiscardable: false`) for audible/`keepRunning` tabs. No duplicated switch state machine.
3. **Ad-Hoc / Untitled Windows — Offer to Adopt on First Install + Immediate Tracking Day-to-Day (`§1`, `§7.2`, `§7.3`, `§8.1`):** On first install, Tabla takes a read-only snapshot and offers 1-click **Offer to adopt** per existing window (undoable for 7 days). Day-to-day, every new plain browser window (`⌘N`) with real tabs is **immediately auto-tracked**, persisted, snapshotted, and synced (local + cloud) as an open **Untitled Space** (`isTemporary: true`, smart fallback label `domain + N`, distinct subtle badge + 1-click Rename / Phase 2 AI name suggestion). Switching to a Space from an unbound window opens the target Space in a **new window** while keeping that Untitled Space open. Unnamed tabs are never lost or excluded from backups/sync.
4. **New Tab Page — Removed from v1 (`§1`, `§2`, `§9`):** Dropped `newtab` entrypoint and `build:newtab` dual-build complexity. One clean Chromium build focused on Tab Management + AI-native features first.
5. **Hybrid AI Support — Mac Companion + Standalone Extension BYO/Jev Keys (`§1`, `§4`, `§7.1`, `§11`):** Keep $0 local Apple Intelligence (`FoundationModels`) + `NLContextualEmbedding` + `tabla-mcp` in `apps/macos-companion`, **and** support direct BYO LLM / TypeSafe Jev API keys inside the extension's Settings (`optional_host_permissions` requested cleanly on key save) so non-Mac / standalone users still get AI auto-naming and move suggestions.
6. **Zero-Knowledge E2E Share Links (`/s/<token>#k=...`) (`§1`, `§4`, `§7.3`, `§10`):** Extension encrypts `ShareBundleV1` client-side (`AES-256-GCM`) with a random 256-bit share key placed solely in the URL `#fragment` (`location.hash`, never sent to the server). `/s/<token>` serves a static client-side decryptor web page that decrypts in-browser, renders the Light/Dark preview, and sends verified bundles to `share-bridge.content.ts` for 1-click Import (optional Argon2id server gate protects ciphertext retrieval before decryption).
7. **Fresh-Eyes UI/UX Design Process (`§8`):** Use Workona's UX as inspiration, but reimagine visuals and hierarchy with fresh eyes (`impeccable` + `mobbin`) — Phase 1's `design` step produces **2–3 genuinely distinct directions** with screenshots at `1440×900` (Home Tab 3-pane) and `390×844` (Side Panel) for owner selection before `build`.
8. **28 Clean-Room Hardening Rules from OSS Audit (`05-oss-implementation-audit.md`):** Splits Flow B into restart (`onStartup`) vs extension reload/update; keys first-run on `meta.deviceId` (never `onInstalled:install`); adds Invariant 11 (30 s OS-shutdown burst freeze); replaces one-sided re-bind with two-sided global 1:1 bipartite assignment + `windows.onCreated`; persists recovery deadlines in `storage.session` + `chrome.alarms`; handles `tabs.onReplaced` + `pendingUrl || url`; enforces single `isRestorableUrl()` allowlist (`chrome://quit` blocked) + strict incognito exclusion; uses Web Locks (`tabla:win:<id>` + `tabla:commit`), `rewriteEpoch`, 30 s switch watchdog, one-by-one `tabs.remove`, drag-lock retry, and pre-close URL re-check; adds `pushedHlc` CAS acks, halt-on-reject chunking, `syncBlocked`, scoped cursors, non-cascading Space tombstones, forward-op undo, execute-time confirm checks, two-tier URL keys (`strictUrlKey` vs `looseUrlKey`), no `data:` favicons, `setAccessLevel('TRUSTED_CONTEXTS')`, IME `isComposing` guard, and local-only search frecency boost.
9. **Phase 1 Clarification Overrides (2026-12-18):**
   - **Tab Suspender removed/deferred for v1:** Drop Tab Suspender timers, settings, background `tabs.discard` automation, and suspender UI badges from Phase 1/v1 (keep `R3` focused cleanly on Vault + opt-in Close-and-Reopen switching; keep Invariant 8 only as a future-safety rule if discard is ever added later).
   - **First-install vs day-to-day plain windows:** First install takes a read-only snapshot and offers 1-click **Offer to adopt** per existing window; day-to-day plain new windows (`⌘N`) with real tabs are **immediately auto-tracked** as open Untitled Spaces (`isTemporary: true`, persisted, snapshotted, synced).
   - **`Cmd+K` / `Ctrl+K` Command Palette & Configurable Shortcuts:** Keep Workona defaults (`⌥S`/`⌥A`/`⌥N`/`⌥D` Mac, `Alt+T` Windows; `⌥W` on `chrome://extensions/shortcuts`), add an in-app `Cmd+K` / `Ctrl+K` Command Palette with autocomplete for actions (`Mov`/`Sav` → Save/Move current tab, Switch Space, New Space, Close Space, etc.), and make keyboard shortcuts configurable wherever possible (in-app Settings customization + direct link to `chrome://extensions/shortcuts`).
   - **Backup path & uninstall protection:** Hourly automatic backups ON by default — Phase 1 (extension-only, Chrome sandbox) writes to `Downloads/Tabla/<profileLabel>-<deviceId8>/` (plus optional user-picked custom folder where supported); Phase 2 (Mac Companion via Native Messaging) moves native automatic hourly backups to `~/Library/Application Support/Tabla/backups/<profileLabel>-<deviceId8>/`. Local backups are **never deleted on uninstall by default** (default OFF); Settings and uninstall notices clearly show the local backup path so users can manually remove it only if desired.

---

## 1. Requirements

Every requirement carries a stable ID (`R1`–`R13`) and a concrete **proof** matched to its surface.

| ID | Requirement | Proof |
|---|---|---|
| **R1** | **Monorepo & Shared Schema Contract:** Single repo with `pnpm` workspaces (`apps/extension`, `packages/shared-schema`), SwiftPM packages (`apps/macos-companion`, `apps/ios`), and Cargo crate (`apps/sync-server`). `packages/shared-schema` is the canonical Zod/TypeScript contract (`SyncEnvelopeV1`, `EncryptedPayloadV1`, `NativeBridgeMessageV1`, `ShareBundleV1`, `FolderSyncV1`, `SwRpc`, `McpTools`), mirrored in Swift `Codable` and Rust `serde` and validated against shared golden fixtures. | **Per phase:** Phase 1 commits `tests/fixtures/golden-{sync,bridge,share,encrypted}.json` and passes `pnpm -r test`; Phase 2 adds `swift test` round-trip validation against the same fixtures; Phase 3 adds `cargo test` round-trip validation. |
| **R2** | **Indestructible Local-First Storage & 11 Invariants:** IndexedDB (`unlimitedStorage` + `navigator.storage.persist()`) with object stores `spaces`, `tabs`, `tabGroups`, `resourceSections`, `resources`, `versions` (500 coalesced checkpoint/delta snapshots per Space + 500 global), `undoJournal` (7-day pinned forward-op records storing `preimages` + `postimages`, exempt from `versions` FIFO pruning; undo emits fresh HLC mutations skipping concurrently modified fields), `wal` (crash-recovery intents), `localFrecency` (`openCount`, `lastOpenedAt` — never synced), and `meta` (`deviceId`, `schemaVersion`, `windowBindings`, `vaultWindowId`, `parkedTabs`, `syncCursors`, `syncBlocked`, `lastExternalBackupAt`). Tombstones live as `state: 2` directly on each entity store (visibility changes *only* via `fieldHlcs.state`; delete/archive on Spaces are non-cascading parent writes). Enforces all 11 data-safety invariants: (1) first-run keyed strictly on absence of IDB `meta.deviceId` (never `onInstalled:install`) with non-destructive snapshot + opt-in adoption & 7-day undo, (2) split Flow B1 (`runtime.onStartup` quiet period blocking **all** persistence until settled; durable deadlines in `storage.session` + `chrome.alarms` checked in every handler; `recoveryPending` on timeout) vs Flow B2 (extension reload/update verifying live tab/window IDs without quiet delay), (3) two-sided global 1:1 bipartite re-binding (`|W∩M| ≥ min(3,|M|)`, window containment `≥0.80`, materialized coverage `≥0.50` keyed on `pinned + strictUrlKey`) + `windows.onCreated` re-bind (`0.80` coverage) + Vault sentinel detection, (4) per-window `tabla:win:<id>` + short global `tabla:commit` Web Locks, `fencesByWindow` (fencing tabs, `expectedGroupUpdates`, `expectedActivations`, `tabs.onReplaced` ID swaps), `rewriteEpoch`, and 30 s queue watchdog, (5) create/move-before-close + re-check `pendingUrl || url` before individual `tabs.remove` + drag-lock retry (3×) + anchor tab on all moves, (6) IDB WAL replay on SW wake & silent shutdown rejection handling, (7) mass-shrink guard (≥30% or >20 materialized tabs, excluding window fixtures), (8) native `chrome.tabs.discard` after URL commit only, (9) first-class pinned/tab-group (`tabGroupId: ULID`)/audible/Split-View (`splitViewId` 140+, `createSplit` 155+) + strict incognito & non-`normal` exclusion + single `isRestorableUrl()` allowlist (`chrome://quit` blocked), (10) automatic profile-isolated external backup to `Downloads/Tabla/<profileLabel>-<deviceId8>/` via offscreen blob URL + completion check + "Restore from Tabla Backup" + never-clobber sync, (11) **30 s OS-shutdown burst freeze** on first `isWindowClosing` so quitting Chrome never closes open Spaces one by one. **Ad-hoc / Untitled windows** are auto-persisted, snapshotted, and synced (`isTemporary: true`, `domain + N` fallback) so unnamed tabs are never lost. | Automated regression suite seeded from `r/Workona` #1–#16, `open-workspaces`, and `TABLA-Tab-Session-Manager` race scenarios passes in both deterministic fake-`chrome` Vitest harness (overlapping 2-window switches, spurious `install`, reload vs startup split, 30 s shutdown burst closing 3 windows, `tabs.onReplaced` during settle, transient drag lock, SW death mid-recovery, 1-tab dragged-out anti-hijack, 501-save forward undo skipping concurrent edit, `chrome://quit` allowlist rejection, incognito exclusion, 78-tab lazy restart re-bind, two-profile Downloads isolation) and real Chrome for Testing (backup → wipe profile → restore → exact counts match). |
| **R3** | **Window ↔ Space Switch Engine:** One active Space per `normal` window (switching to a Space already open in another window focuses that window by default; `⌘`-click opens/moves explicitly; switching from an unbound ad-hoc window opens target in a **new window** and preserves the ad-hoc window as an open Untitled Space). **Default `switchMode: 'vault'`:** moves outgoing tabs via `chrome.tabs.move` into a single minimized Vault window (`vault.html` pinned sentinel, non-authoritative cache backed by IDB before move — closing Vault in Dock loses zero data, `🔊` badge if Vault space plays audio) and moves them back on return (<50 ms, scroll/forms intact). **Opt-in `switchMode: 'close'`:** reuses `closeSpace` + `materializeSpace` (built for `×` Close Space & restart restore) + collapsed parked tab group (invisible marker, `autoDiscardable: false`, 5-min sound grace) for audible/`keepRunning` tabs. Keeps window-scoped pins by default (deduping existing pins on restore; space-scoped optional). *(Tab Suspender automation is removed/deferred for v1; Invariant 8 stays documented as a future-safety rule.)* | Real Chromium Playwright E2E test switching between two 40-tab Spaces in both `'vault'` and `'close'` modes records 0 lost tabs, zero data loss when the minimized Vault window is closed, preserved `tabGroups` and pinned tabs, and survives injected transient drag locks & partial `tabs.remove` errors. |
| **R4** | **Workona Keyboard Shortcuts, `Cmd+K` Command Palette & Configurable Bindings:** Manifest registers Chrome's 4 suggested defaults matching Workona: `Alt+S` (`⌥S`) Universal Search, `Alt+A` (`⌥A`) Quick Space Switcher (`⌥A` + `Return` toggles last 2 tabs across Spaces), `Alt+N` (`⌥N`) New Space / Temporary Session, and `quick-save-move` (`⌥D` on macOS, `Alt+T` on Windows/Linux). Commands focus the active Pinned Home Tab (default) or call synchronous `chrome.sidePanel.open({ windowId })` before any `await` when Side Panel mode is selected. `Alt+W` (`⌥W` Close Space), `open-manager`, and `collapse-other-groups` are registered as user-assignable commands + configurable in-app shortcuts (ignoring focused inputs and `event.isComposing` IME composition). Adds an in-app `Cmd+K` / `Ctrl+K` Command Palette with autocomplete for actions (`Mov`/`Sav` → Save/Move current tab, Switch Space, New Space, Close Space, etc.). Settings exposes configurable in-app shortcut bindings wherever possible plus a direct link to `chrome://extensions/shortcuts` for global Chrome commands. | (a) Manifest JSON assertions; (b) Playwright SW-target `onCommand` dispatch test in both Home Tab and Side Panel modes; (c) Playwright keyboard walkthrough (`Return`, `⌘Return`, middle-click background open, `D`, `→`, `Backspace`, `⌥W`, `Cmd+K`/`Ctrl+K` Command Palette autocomplete `Mov`/`Sav`, custom shortcut rebinding, IME `isComposing` Enter guard, diacritic safety); (d) manual Comet verification checklist line for OS shortcuts & toolbar click. |
| **R5** | **Workona JSON Importer (Real-World Scale):** Imports Workona `userData-*.json` faithfully: preserves Space Groups (`Workspaces`), active Space color tokens (`red`, `purple`, `orange`, `green`, `magenta`, `teal`, `blue`, unknown → neutral), archived Spaces (`archived: true`, skipping 158 empty archived Spaces by default behind an `"Include empty archived spaces"` toggle), tabs, and resources. Drops `User` PII and never logs filename; drops `workona.com/0/*`; skips empty `Notes`; ignores `Tasks` in UI; flags `file://` and `chrome://`, rejects `javascript:`/`data:`; keeps duplicates on import and offers a 1-click post-import Duplicate Cleanup preview; handles emoji/CJK, 503-char titles, 2,048-char URLs, and `title === url` domain fallback. | Fixed synthetic fixture `tests/fixtures/workona-export.synthetic.json` (from `04` §B4) passes exact counts and PII-free log sentinel check; generated full-scale synthetic benchmark (608 input Spaces / 7,351 links) asserts: default import retains 450 Spaces (608 − 158 empty archived) and drops Workona app links; full-retention stress run (toggle ON = 608 Spaces) imports in <1.5 s and yields <10 ms keyword search p95. |
| **R6** | **Workona-Inspired, Fresh-Eyes Extension UI (`home.html` Default + Opt-In `sidepanel.html`):** Single clean extension build (no New Tab override). Default host is Workona-style **Pinned Home Tab** (`home.html`, pinned at index 0 per normal window, colored Space letter-badge favicon, 3-pane desktop layout), with **Chrome Side Panel** (`sidepanel.html`) available as a modular Settings toggle sharing the exact `<TablaApp />` root (~95% shared code). Rethought with fresh eyes (`impeccable` + `mobbin`) across 2–3 distinct candidate directions selected by the owner before building: Space sidebar (Open Spaces grouped on top by default + Untitled badge, Space Groups, configurable link counts, hover tab-peek with 1-click close, drag-and-drop `"Drop here to create a new Space"`, Archive, Settings `⚙`, Shortcuts `?`, Sync/Backup dot), Space Header (accent bar, title/`Untitled` + 1-click rename + AI Suggest Name, 3-state autosave indicator, Share, `⋮`), Open Tabs + Saved Resources (two-column at ≥960 px / stacked at 390 px, per-tab cues: dimmed/`⏸` discarded, `○` lazy, `🔊` audible/in-Vault, `📌` pinned, filled bookmark, `×N` duplicate badge + preview modal, hover `⋮⋮` + actions, multi-select toolbar + 8 s Undo toast, `⟲ History` with checkboxes/diff + 7-day Undo tab), `⌥S` Universal Search modal with Space-colored pills, filter chips, local frecency boost, and context-free Settings modal in Light + Dark mode. | Phase 1 `design` step renders 2–3 genuinely distinct directions at 1440×900 & 390×844 for owner pick; built app passes Playwright checks across all §8 states (`home.html` 1440×900 & `sidepanel.html` 390×844, Light/Dark), 0 console errors, and 60 fps virtualized scroll on 608 Spaces / 7,351 links. |
| **R7** | **Fast Hybrid Search & Hybrid AI (Extension + Companion):** Phase 1 runs in-memory MiniSearch BM25/prefix/fuzzy keyword index blended with local-only `openCount`/`lastOpenedAt` frecency (<10 ms at 7,351 links) over open tabs, saved resources, snapshots, history, and archived Spaces. Phase 2 connects the macOS companion for $0 on-device Apple Intelligence (`FoundationModels`) + `NLContextualEmbedding` hybrid search (RRF `k=60`, top 200 each) AND adds standalone extension BYO LLM / TypeSafe Jev API keys in Settings (`optional_host_permissions` on key save) so non-Mac / standalone installs also get AI naming & tab-move suggestions. | Benchmark output showing p95 keyword search <10 ms on 7,351 links (Phase 1); RRF hybrid query fixture + standalone extension BYO/Jev mocked tests + macOS companion live AI tests (Phase 2). |
| **R8** | **Native macOS 26 Swift Companion & Chunked Native Messaging Bridge:** SwiftPM (`swift-tools-version: 6.2`, minimum `6.2.3+`, tested on Swift `6.4.4` / Xcode `27.3`, `.macOS("26.0")`) menu bar app (`TablaCompanion`) + stdio↔Unix-socket relay (`tabla-bridge`) installed for Comet, Chrome, and Brave with a pinned extension ID (`manifest.key`). Uses chunked framing (`≤256 KiB` chunks with SHA-256 checksum, ack, retry, and error envelope — never exits on oversized frames). Hosts: (1) bidirectional local folder & iCloud Drive sync (`FolderSyncV1` per-device append-only op logs `ops/<deviceId>.jsonl` + `library.remoteDelta` back to extension), (2) Apple Intelligence `FoundationModels` ($0 default) for Space auto-naming, unsaved-window suggestions, misplaced-tab move suggestions, and AI reorganization, (3) on-device embeddings (`NLContextualEmbedding` with keyword-only fallback), (4) TypeSafe Jev System-1 fast classifier (`https://api.typesafe.ai/v1/systemone`, `jev-latest`) ported from `shoulder-angel` + `constella`, and (5) optional BYO LLM API keys in macOS Keychain. | `swift test` passes offline contract/cluster/RRF/Jev-mock tests plus a **5 MB synthetic library chunked round-trip** through `tabla-bridge` with mid-transfer disconnect & companion-absent recovery; live macOS 26 smoke test shows `FoundationModels` naming at $0 and live Jev smoke test at <$0.10. |
| **R9** | **Claude Code MCP Server (`tabla-mcp`):** Swift executable using `modelcontextprotocol/swift-sdk` (`1.0.0`) over stdio, talking to `TablaCompanion` over Unix socket. Exposes 6 concise tools with explicit JSON schemas: `tabla_list_spaces`, `tabla_search`, `tabla_get_space`, `tabla_propose_organization`, `tabla_apply_changes`, `tabla_restore_snapshot`, plus `tabla_undo_batch`. Unified mutation policy across all write/restore tools: any bulk (>5 tabs) or destructive action (delete, archive, close, restore) returns a preview + single-use, 5-minute `proposalId` bound to `(diffHash, currentLibraryHlc)` that requires explicit user confirmation in `TablaCompanion`'s approval prompt (or user-supplied confirm token), and logs a 7-day undoable `batchId`. | CLI transcript + automated tests of MCP stdio JSON-RPC covering 5-tab vs 6-tab move, 1-tab delete, bulk restore, refusal, replay, stale-HLC rejection, and `tabla_undo_batch`. |
| **R10** | **Rust Sync & Zero-Knowledge E2E Space Sharing Server (`tabla.pragnyalabs.com`):** Lightweight `axum` `0.8.9` + `sqlx` `0.9.1` (SQLite WAL) binary cross-compiled for `x86_64-unknown-linux-gnu`, running as a systemd service on `127.0.0.1:<port>` behind nginx + certbot + Cloudflare. Sync API (`/api/v1/sync/*`) uses per-user bearer token (`/home/agent/apps/tabla/.env`, chmod 600; server fails closed if `TABLA_AUTH_TOKEN_HASH` is missing), HLC delta sync, permanent tombstones, and optional client-side AES-256-GCM E2E encryption (`EncryptedPayloadV1`, off by default for personal server, toggleable). **Zero-knowledge share links (`/s/<token>#k=<key>`):** `/api/v1/shares` stores *only* client-side AES-256-GCM encrypted `ShareBundleV1` ciphertext (+ optional Argon2id server unlock gate, expiry TTL, revoke token) — the server **never** receives the decryption key (`#fragment`) or plaintext Space contents. `/s/<token>` serves a static zero-knowledge web decryptor shell (`Cache-Control: no-transform, private`, generic OG metadata, zero access to private `sync_entities`) that decrypts in-browser from `location.hash`, renders the Light/Dark preview, and triggers 1-click **"Import into Tabla"** via scoped content-script receiver + `.tabla-share.json` download fallback. Passcode unlock rate-limited at `5 req / 10 min` keyed by `(X-Real-IP, shareToken)`. Matching `6 MiB` body limit in nginx and Axum. | `cargo test` passes unit/integration/auth/fail-closed/two-`X-Real-IP`-bucket/passcode/expiry/413 tests; live E2E `curl` + Playwright on `https://tabla.pragnyalabs.com/s/<token>#k=...` verifying server SQLite stores ciphertext only (zero plaintext URLs/titles in DB), browser decrypts preview at 390/1440 px, real click-import into fresh extension, independent IP rate-limit buckets, near-5 MiB & >6 MiB body limit, latency, and RSS RAM. |
| **R11** | **Multi-Backend Sync Adapters & E2E Encryption:** Unified bidirectional `SyncBackend` interface (`pull`, `push`, `checkpoint`) distinct from one-way Downloads backup, supporting: (1) Local Folder / iCloud Drive (`FolderSyncV1` via macOS companion), (2) Self-hosted Rust server (`tabla.pragnyalabs.com`), and (3) Google Drive `appDataFolder` OAuth (`identity` permission, configurable Client ID, 1-hour token refresh). Driven by IDB-persisted `pushedHlc` outbox with **compare-and-set ack** (retaining dirty state on concurrent mid-flight edits), ordered halt-on-reject chunking, persisted `syncBlocked` poison quarantine, exponential retry (`2s→60s ±20%`, `Retry-After`, 5×5xx slow-probe), serialized per-backend session with `sessionEpoch`, and cursors keyed by `(backendKind, originOrFolderId, accountId)` with authoritative full pull on `schemaVersion` bump. Optional AES-256-GCM E2E encryption (`EncryptedPayloadV1`) with PBKDF2-SHA256 / 256-bit recovery key, AAD metadata binding, `locked` state, and resumable migration. | Cross-language (TS/Swift/Rust) convergence tests: concurrent edit mid-push stays dirty after ack, chunk-2 rejection halts chunk 3, poison entity quarantined, backend switch `sessionEpoch` guard, two offline writers, concurrent rename + section move, tombstone non-resurrection (`fieldHlcs.state`), forward undo skipping concurrently changed field, E2E decrypt/wrong-key/tamper/interrupted migration; live E2E verified for Local/iCloud and Hetzner (Google Drive live waits on owner OAuth Client ID). |
| **R12** | **Phase 4 SwiftUI iPhone Companion App (`apps/ios`):** Offline-first SwiftUI iOS app sharing `TablaCore` models/HLC/SyncClient. Primary two-way sync via `tabla.pragnyalabs.com`; optional iCloud Drive folder sync via one-time `UIDocumentPickerViewController` grant saved as a security-scoped bookmark in App Group `group.com.pragnyalabs.tabla`. Includes iOS Share Extension writing atomic `ShareIntakeItem` records to the App Group container (works while main app is terminated; idempotent drain on launch/sync with inline error/retry). | `xcodebuild` builds for iOS Simulator, `swift test` passes shared sync/intake tests, and Simulator E2E verifies offline Share Extension save while app is terminated → relaunch → link present in chosen Space → reconnect syncs exactly 1 copy to second device + Light/Dark screenshots. |
| **R13** | **Independent 4-Phase Merge & Schema Compatibility:** Phases 1–4 ship as 4 independent merged PRs with forward/backward schema safety: `schemaVersion` checked on IndexedDB open, backup restore, bridge handshake, and sync pull; unknown newer major versions refuse cleanly without clearing data; unknown additive fields are preserved. | Each PR builds and passes its full test suite standalone; compatibility tests verify upgrading Phase 1 DB → Phase 2/3, and opening a newer-version payload on an older client without data loss. |

---

## 2. Not in Scope

Explicitly excluded from Tabla (per owner preferences and `00-synthesis.md` §2.3):
- Workona **Automations**, **Space Templates**, **Doc Templates**, and **auto-creating app content or auto-creating spaces**.
- **Docs, Notes, Chat (Slack), Tasks / My Tasks**, and **Space custom property fields**.
- **Team management, Clients, multi-user presence/editing** (single-user only; sharing is read-only links).
- **Connected Apps / plugins / default apps** (no Google Drive/Figma/Asana/Slack app connectors in Universal Search; Google Drive is strictly a sync storage backend via `appDataFolder`).
- **Legacy browser support** (Firefox/Safari extensions, MV2, Chrome <130) — Chromium 130+ only (Comet, Chrome, Brave, Edge).
- **Chrome Web Store / Mac App Store / App Store distribution** in this initial 4-phase rollout (load unpacked from GitHub for extension; build-it-yourself for Mac/iOS).
- **Rust/WASM indexing in Phase 1** (MiniSearch in JS is <10 ms at 7,351 links; WASM deferred unless page-content indexing is ever added).
- **New Tab page override:** Dropped from v1 (future roadmap; focus first on Tab Management + AI-native features).
- **Tab Suspender:** Deferred/removed for v1 (no automatic discard timers, settings, background `tabs.discard` automation, or suspender UI badges in Phase 1; Invariant 8 remains documented as a future-safety rule).
- **Direct CloudKit (`CKDatabase`) provisioning** in Phases 1–4 (Decision 0.2).

---

## 3. Must Not Break

| What is at risk | Check that proves it still works |
|---|---|
| **Stage 0 research docs, `.t3/harness.json`, and `docs/OVERNIGHT_DECISIONS.md` §§1–2** | `git diff main -- docs/research/ .t3/harness.json` is empty; automated check verifies `docs/OVERNIGHT_DECISIONS.md` sections 1–2 remain byte-identical while sections 3–8 are appended by later runs. |
| **Privacy of owner's real Workona export & secrets** (`.env` with `JEV_API_KEY`, real `userData-*.json`) | `git ls-files` and `git grep` confirm zero `.env`/real exports tracked, **plus** a synthetic PII sentinel check runs against actual captured test logs, backup files, and release zips (including gitignored output). |
| **Owner's live browser profile & Workona tabs** | All automated extension tests run in an isolated Playwright / Chrome for Testing profile, never against the owner's Comet Default profile or live Workona windows. |
| **Shared Hetzner server (`ubuntu-4gb-hertz1-10`)** running 15+ live sites (`pragnyalabs.com`, `kosha`, `umami`, `vmbridge`, etc.) | Before deploy: `sudo ss -ltnp` confirms unused port; `sudo nginx -t` passes before `sudo systemctl reload nginx`; no existing systemd unit, Docker container, or nginx site is modified; post-deploy `curl -sI https://pragnyalabs.com` stays `200`. |

---

## 4. Approach

1. **WXT (`0.21.5`) + React `19.3` + Tailwind CSS `4.3` + shadcn/ui (Base UI) for `apps/extension`:** First-class MV3 entrypoints (`background`, `home`, `sidepanel`, `vault`, `offscreen`, `share-bridge.content`), manifest `key` injection for a stable extension ID, HMR, and Vitest compatibility. *Rejected:* `@crxjs/vite-plugin` and raw Vite.
2. **IndexedDB (`idb` `8.0.4`) as Single Source of Truth + Service-Worker-Only Writer + Web Locks:** Fine-grained stores avoid rewriting a 4 MB JSON blob on every tab change and eliminate multi-context write races by routing all mutations through the MV3 Service Worker via typed RPC (`navigator.locks` per-window `tabla:win:<id>` + short global `tabla:commit`). Single tombstone representation (`state: 2` on each entity store, controlled strictly by `fieldHlcs.state`). *Rejected:* `chrome.storage.local` blob and duplicate `tombstones` store.
3. **Minimized Vault Window Switcher (Default) + Modular Close-and-Reopen (Opt-In) with Per-Window Fences, WAL & Recovery:** Both `switchMode: 'vault'` (default) and `switchMode: 'close'` (opt-in) share the exact same per-window queue, `fencesByWindow`, WAL, `rewriteEpoch`, `30 s` watchdog, and IDB persistence-before-move guarantees. Default `'vault'` moves leaving tabs via `chrome.tabs.move` into a single minimized `vault.html` sentinel window (`"Tabla — Hidden Tabs (Safe to Close)"`) for instant <50 ms switches with zero reloads; closing the Vault window in Dock loses **zero** data because IDB is authoritative and reopens missing Spaces cleanly. Opt-in `'close'` reuses the exact `closeSpace` + `materializeSpace` path already required for `×` Close Space and browser restarts, plus a collapsed parked group (`autoDiscardable: false`, 5-min sound grace) for audible/`keepRunning` tabs. Ad-hoc unbound windows always open the target Space in a new window and auto-persist/sync as an open Untitled Space. *Rejected:* placeholder `suspended.html` URLs and separate unshared state machines.
4. **Pinned Home Tab Default + Opt-In Side Panel (`hostMode`):** Default `homeTab` maintains one pinned far-left `home.html` tab per normal non-incognito window (colored Space letter badge, wide 3-pane Workona-style layout, `tab.frozen` reload & fork duplicate-pin cleanup). Opt-in `sidePanel` mounts the identical `<TablaApp />` root inside Chrome's native Side Panel (`chrome.sidePanel.open({ windowId })` called synchronously before any `await`) with ~95% shared UI code. One single clean extension build (no New Tab override). *Rejected:* Dual builds (`build:newtab`) or duplicating UI code across hosts.
5. **Fresh-Eyes UI/UX Directions (`impeccable` + `mobbin`):** Take Workona's workspace model and shortcuts as inspiration, then generate 2–3 genuinely distinct visual/UX directions (`1440×900` Home Tab + `390×844` Side Panel) during Phase 1's `design` step for interactive owner selection prior to `build`.
6. **Profile-Isolated Uninstall-Proof External Backup (`chrome.downloads` + `offscreen` → Phase 2 Mac app-data path):** Distinct from bidirectional sync, hourly automatic backups are ON by default. In Phase 1 (extension-only, where Chrome sandboxes writes to `Downloads/` and blocks `~/Library/Application Support/`), the extension creates blob URLs in an `offscreen` document (`Reason.BLOBS`) and writes to `Downloads/Tabla/<profileLabel>-<deviceId8>/latest.json` (plus `prev-good.json`, daily `YYYY-MM-DD.json`, and an optional user-picked custom folder where supported) on first save/import and hourly. Watches `downloads.onChanged` for `complete` vs `interrupted` (surfacing Chrome's "Ask where to save" interruptions on the Sync/Backup dot and pausing retries until resolved), erases backup entries from `chrome://downloads`, and provides **"Restore from Tabla Backup"** in Settings. In Phase 2, the Mac Companion (via Native Messaging) moves native automatic hourly backups to `~/Library/Application Support/Tabla/backups/<profileLabel>-<deviceId8>/`. Local backups are **never deleted on uninstall by default** (default OFF); Settings and uninstall notices clearly show the local backup path so users can delete it manually only if desired. *Rejected:* Shared un-scoped filename (profile clobber) and SW `URL.createObjectURL` (unavailable in MV3 SW).
7. **Chunked Native Messaging Bridge + Hybrid AI (Mac Companion + Extension BYO/Jev):** MiniSearch (`7.2.0`) + local frecency runs <10 ms keyword search in the extension. `tabla-bridge` uses ≤256 KiB chunked framing with SHA-256 verification and acks in both directions. Apple Intelligence `FoundationModels`, `NLContextualEmbedding` + RRF (`k=60`), `constella`-style clustering + TypeSafe Jev, BYO LLM keys, bidirectional `FolderSyncV1` (local + iCloud Drive), and `tabla-mcp` (`modelcontextprotocol/swift-sdk` `1.0.0`) run in the macOS 26 companion — while direct BYO LLM & TypeSafe Jev keys also work directly from extension Settings (`optional_host_permissions`) when no Mac companion is installed. *Rejected:* Single-frame snapshot messaging, WASM in Phase 1, and locking AI strictly to macOS.
8. **Lightweight Rust `axum` `0.8.9` + `sqlx` `0.9.1` (SQLite WAL) Server + Zero-Knowledge Shares:** Single Linux `x86_64` binary (<15 MB RSS RAM) at `/home/agent/apps/tabla/`, fail-closed bearer auth, `(X-Real-IP, shareToken)` rate limiting, matching `6 MiB` nginx/Axum body limits, and zero-knowledge `/s/<token>#k=...` shares (client encrypts `ShareBundleV1` with AES-256-GCM before upload; server stores opaque ciphertext only; browser JS decrypts via `location.hash`). *Rejected:* Server-readable share plaintext and peer-IP-only rate limiting.
9. **Universal Field-Level HLC Merge + IDB Outbox + Forward-Op Undo:** Every mutable synced entity carries `hlc`, `fieldHlcs`, and `state` (`0/1/2`). Non-cascading Space tombstones mutate only `fieldHlcs.state`; `pushedHlc` outbox uses CAS acks and halt-on-reject chunking (`syncBlocked` quarantine); scoped cursors prevent cross-server resets; undo applies forward ops with fresh HLCs skipping concurrently modified fields; optional AES-256-GCM E2E encryption authenticates routing metadata via AAD. *Rejected:* Whole-record LWW, volatile SW outbox, and preimage-clobbering undo.

---

## 5. Versions Checked (2026-12-17)

| Ecosystem | Package / API | Version | Note |
|---|---|---|---|
| Extension | `wxt` | `0.21.5` | MV3 build framework (`wxt-v0.21.5`); Context7 verified `sidepanel` & `manifest` |
| Extension | `vite` | `8.4.4` | Bundler for WXT |
| Extension | `react` / `react-dom` | `19.3.1` | UI runtime |
| Extension | `tailwindcss` | `4.3.5` | CSS custom property tokens |
| Extension | `shadcn` (CLI / Base UI) | `4.24.1` | Owned primitives customized to Tabla tokens |
| Extension | `@tanstack/react-virtual` | `3.15.3` | Virtualized 600+ Spaces & 7,000+ tabs |
| Extension | `minisearch` | `7.2.0` | In-memory BM25/prefix/fuzzy keyword index |
| Extension | `idb` | `8.0.4` | Typed IndexedDB wrapper |
| Extension | `zod` | `4.6.7` | Runtime validation for Workona import, RPC, sync, share |
| Extension | `sonner` | `2.0.8` | Bottom-left Undo toasts |
| Extension | `lucide-react` | `1.94.0` | Consistent icon set |
| Extension | `typescript` / `vitest` / `@playwright/test` | `7.1.2` / `5.1.2` / `1.66.1` | Type check, unit/TDD harness, real Chromium E2E |
| Browser APIs | Chrome MV3 (`sidePanel`, `tabs.discard`, `tabGroups`, `storage.session`, `downloads`, `offscreen`, `alarms`, `favicon`, `nativeMessaging`, `identity`, `scripting`) | Chromium 130+ (Comet 158) | `splitViewId` 140+, `createSplit` 155+ feature-detected; Context7 verified `sidePanel` & `downloads` |
| macOS / iOS | Swift / Xcode / macOS SDK | Swift `6.4.4` (min `6.2.3+`) / Xcode `27.3` / `.macOS("26.0")` | `swift-tools-version: 6.2`; `FoundationModels` verified `available` (`knowledge.md`) |
| macOS | `modelcontextprotocol/swift-sdk` | `1.0.0` | Released 2026-12-16; requires Swift `6.2.3+` |
| Server (Rust) | `axum` / `tokio` / `sqlx` / `tower-http` | `0.8.9` / `1.54.2` / `0.9.1` / `0.7.1` | Context7 verified `axum` 0.8; SQLite WAL; `DefaultBodyLimit` raised to 6 MiB on upload routes |
| Server (Rust) | `argon2` / `sha2` / `rand` / `base64` / `serde` / `serde_json` / `tracing` | `0.6.0` / `0.11.3` / `0.10.5` / `0.23.1` / `1.0.230` / `1.0.157` / `0.1.45` | No `aes-gcm` on server (E2E encryption is client-side only) |

---

## 6. How This Uses Existing Code & Reference Repos

- **Kept unchanged in `tabla-tab-manager`:** `LICENSE`, `docs/research/00..05`, `.t3/harness.json`, `.gitignore`, `docs/OVERNIGHT_DECISIONS.md` §§1–2.
- **Added from `04-comet-live-workona-audit.md` §B4:** `tests/fixtures/workona-export.synthetic.json` + generator script for full-scale 608-Space / 7,351-link synthetic stress fixture.
- **Pattern-referenced (read-only, no cross-repo imports):**
  - `~/SoftwareProjects/shoulder-angel`: `angel-bridge` (upgraded to ≤256 KiB chunked framing + error envelope instead of exit-on-oversize), `Bridge.swift` (`NWListener` Unix socket), `Judge.swift` (`JevClient` `https://api.typesafe.ai/v1/systemone`, `jev-latest`, "code decides; model supplies inputs"), `package_app.sh` (Comet/Chrome/Brave `NativeMessagingHosts` installer).
  - `~/SoftwareProjects/constella`: `groups.py` (MiniBatch K-Means `choose_k`, central + farthest-point `spread`), `labels.py` (top-8 cosine `shortlist`, `ACCEPT = 0.8`, `DOUBTFUL_BELOW = 0.9`), `jev.py` (`DiskCache` + `Spend` cap).
  - `~/SoftwareProjects/kosha-knowledge-library`: `SEARCH_DESIGN.md` (RRF `k = 60`, weights `1.0 / 1.0`, top 200 each), `mcp_server.py` (concise tool surface, preview + confirm token, undo batch ID).

---

## 7. Design and Important Details

### 7.1 Target Monorepo Layout & Extension Manifest Permissions

```text
tabla-tab-manager/
├── package.json & pnpm-workspace.yaml
├── docs/ { ARCHITECTURE.md, OVERNIGHT_DECISIONS.md, research/00..05 }
├── PRODUCT.md
├── tests/fixtures/
│   ├── workona-export.synthetic.json
│   └── golden-{sync,bridge,share,encrypted}.json
├── packages/shared-schema/           # Phase 1: Entities, HLC, two-tier URL keys, isRestorableUrl, Contracts v1, Constants
├── apps/extension/                   # Phase 1: WXT MV3 extension
│   ├── wxt.config.ts                 # Pinned manifest.key, 4 suggested commands, permissions
│   ├── entrypoints/
│   │   ├── background.ts             # Single-writer SW, Web Locks, Vault/Close switch, WAL, suspender, alarms, native bridge
│   │   ├── home/                     # Default UI host: Pinned Home Tab (3-pane)
│   │   ├── sidepanel/                # Opt-in UI host: Chrome Side Panel (same <TablaApp />)
│   │   ├── vault/                    # Minimized Hidden Vault sentinel ("Tabla — Hidden Tabs (Safe to Close)")
│   │   ├── offscreen/                # Reason.BLOBS for Downloads backup blob URLs
│   │   └── share-bridge.content.ts   # Scoped 1-click import receiver for configured share origins
│   └── src/{storage,engine,importer,search,sync,ui,config}/
├── apps/macos-companion/             # Phase 2: SwiftPM (swift-tools-version: 6.2, .macOS("26.0"))
│   └── Sources/{TablaCore,TablaAI,TablaCompanion,tabla-bridge,tabla-mcp}/
├── apps/sync-server/                 # Phase 3: Cargo (axum + sqlx SQLite WAL)
│   └── {migrations/,src/,templates/share.html,deploy/}
└── apps/ios/                         # Phase 4: SwiftUI iPhone app + ShareExtension (App Group)
```

**Extension MV3 Manifest Permissions (`apps/extension/wxt.config.ts`):**
- Required: `sidePanel`, `tabs`, `tabGroups`, `storage`, `unlimitedStorage`, `downloads`, `offscreen`, `alarms`, `favicon` (enables `/_favicon/?pageUrl=...` for imported/closed tabs).
- Phase 2+: `nativeMessaging`, plus `optional_host_permissions: ["https://*/*"]` for direct extension BYO LLM / Jev endpoints (when configured without Mac companion).
- Phase 3+: `identity` (Google Drive `appDataFolder`), `scripting` + `optional_host_permissions: ["https://*/*"]` (to dynamically register `share-bridge.content.ts` on a user's self-hosted share origin — request `permissions.request` synchronously in click gesture and re-sync listeners on `onInstalled`/`onStartup`/`permissions.onAdded/onRemoved`; `https://tabla.pragnyalabs.com/s/*` is declared statically). Call `chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })` at SW start.

### 7.2 Data Model, IndexedDB Schema & Universal HLC Rules

Every mutable synced entity (`SpaceGroup`, `Space`, `TabRecord`, `TabGroupRecord`, `ResourceSection`, `ResourceItem`) carries:
- `id: string` (ULID)
- `state: 0 | 1 | 2` (`0 = active`, `1 = archived`, `2 = deleted` permanent tombstone)
- `hlc: HlcTimestamp` (`"<epochMs_13>:<counter_4hex>:<deviceId_8>"`)
- `fieldHlcs: Record<string, HlcTimestamp>` (per-field clock for every mutable field)

**Entity specifics:**
- `SpaceGroup`: `{ id, title, order, collapsed, state, hlc, fieldHlcs }`
- `Space`: `{ id, groupId, title, description?, color, order, isTemporary, activeTabId, lastOpenedAt, createdAt, state, hlc, fieldHlcs }`
- `TabRecord`: `{ id, spaceId, url, strictUrlKey, looseUrlKey, title, favIconUrl?, order, pinned, pinnedScope: 'window'|'space', keepRunning, tabGroupId?, splitViewPairId?, lastActiveAt, state, pushedHlcByBackend?, hlc, fieldHlcs }` (`chromeGroupId ↔ tabGroupId` lives ONLY in live session memory, never persisted or synced; `favIconUrl` forbids inline `data:` blobs, rendering via `/_favicon/?pageUrl=`).
- `TabGroupRecord`: `{ id, spaceId, title, color, collapsed, state, pushedHlcByBackend?, hlc, fieldHlcs }`
- `ResourceSection`: `{ id, spaceId, title, description?, order, collapsed, state, pushedHlcByBackend?, hlc, fieldHlcs }`
- `ResourceItem`: `{ id, spaceId, sectionId, url, strictUrlKey, looseUrlKey, title, customTitle, description?, kindLabel, order, state, pushedHlcByBackend?, hlc, fieldHlcs }`

**Local-Only (Never Synced) IndexedDB Stores:**
- `versions`: Coalesced checkpoint/delta snapshots (`SpaceSnapshot`). Autosave coalesces to **at most 1 snapshot per Space per 5 minutes** unless tab count changes by ≥3 tabs or an explicit event (`switch`, `close-space`, `import`, `sync-pull`, `first-run`, `mass-shrink-guard`, `manual`) occurs. Stores `activeTabId`, `tabGroups`, and `tabs`. Retains 500 per Space + 500 global.
- `undoJournal`: Pinned **7-day** forward-op records (`{ batchId, op, createdAt, expiresAt, affectedIds, preimages: Record<store, Entity[]>, postimages: Record<store, Entity[]>, windowContext? }`). **Exempt from `versions` FIFO pruning**. Undo emits new mutations with fresh HLCs field-by-field only where current local values still match `postimages`, reporting any concurrently edited fields left intact.
- `wal`: Crash-recovery intents (`{ opId, op, windowId?, fromSpaceId?, toSpaceId?, preimageBatchId, expectedCreatedTabIds, expectedRemovedTabIds, status: 'pending'|'committed'|'rolled-back'|'partial', createdAt }`).
- `localFrecency`: `{ looseUrlKey, openCount, lastOpenedAt }` — blended locally into `⌥S`/`⌥A` search ranking without generating synced HLC writes.
- `meta`: `deviceId` (presence detects initialized profile; never rely on `onInstalled:install`), `profileLabel`, `schemaVersion` (integer `1`), `vaultWindowId?`, `parkedTabs`, `windowBindings: Record<string, WindowBinding>` (persists `{ spaceId, lastWindowId, materializedTabIds: string[], deferredTabIds: string[], materializedUrlMultiset: string[], updatedAt }`), `syncCursors[backendKind][originOrFolderId][accountId]`, `syncBlocked` (quarantined poison entities excluded from auto-retry), `lastExternalBackupAt`, `backupStatus`.

**HLC Convergence & Tombstone Rules:**
1. **Field-level merge:** For each field `f`, compare `incoming.fieldHlcs[f]` vs `local.fieldHlcs[f]` lexicographically (`epochMs` → `counter` → `deviceId` deterministic tie-break). Higher wins.
2. **Non-cascading tombstone & visibility isolation:** Visibility (`state`) changes **only** through `fieldHlcs.state`; merges of other fields (like `title`) never alter `state` regardless of their HLC, so a late title edit can never resurrect a deleted Space. Deleting/archiving a Space writes **only the parent Space row** (O(1) IDB & sync write); children inherit visibility at read time, and hard compaction is local-only. Restoring creates a **new ULID** or flips `state` with strictly higher `fieldHlcs.state`.
3. **Orphan guard:** If a child `TabRecord` or `ResourceItem` arrives whose parent `Space` is `state: 2`, it stays tombstoned/hidden; if parent hasn't arrived yet in a paginated pull, it is held in a pending buffer until page apply finishes.
4. **IDB Outbox, CAS Ack & Halt-on-Reject Chunking:** Dirty entities are queried from IDB (`hlc > pushedHlcByBackend[backendKey]`). On push ack, set `pushedHlc = pushed.hlc` **only if `row.hlc === pushed.hlc`** (mid-flight edits remain dirty). Push in dependency order (`tombstones → SpaceGroups → Spaces → TabGroups/Sections → Tabs/Resources`) and **halt subsequent chunks on any rejection**; repeatedly rejected items enter `meta.syncBlocked`.
5. **Serialized Sync Session & Scoped Cursor Atomicity:** Never interleave push and pull per backend; bump `sessionEpoch` on backend/account/E2E-key changes to discard stale in-flight responses; pull waits for rejected-push reconciliation; trigger one authoritative `cursor = 0` full pull on first backend sight, `schemaVersion` bump, or capability change, committing cursor + migration marker in one IDB transaction.
6. **Schema evolution & URL safety:** IndexedDB `onupgradeneeded` runs transactional migrations; unknown additive fields pass through; `schemaVersion > SUPPORTED_SCHEMA_VERSION` refuses cleanly without wiping local data. Every tab materialization path passes through `packages/shared-schema`'s single `isRestorableUrl()` allowlist (`http`, `https`, own `chrome-extension:`, `about:blank`, safe `chrome://` pages; rewrites `chrome://new-tab-page → chrome://newtab/`; blocks `chrome://quit|restart|crash|kill|hang`, `javascript:`, `data:`; `file://` requires explicit prompt).

### 7.2.1 Exact Module Contracts (`packages/shared-schema`)

All four phases program against these versioned TypeScript contracts (with Swift `Codable` and Rust `serde` mirrors):

1. **`SyncEnvelopeV1` (Server & Cloud Sync):**
   - `SyncItemV1`: `{ entityType: 'group'|'space'|'tab'|'tabGroup'|'resourceSection'|'resource', entityId: string, hlc: HlcTimestamp, state: 0|1|2, encrypted: boolean, payload: Record<string, unknown> | EncryptedPayloadV1 }`
   - `SyncPushRequestV1`: `{ schemaVersion: 1, deviceId: string, batchId: string, items: SyncItemV1[] }` (batched to `≤1 MiB` encoded JSON per request)
   - `SyncPushResponseV1`: `{ accepted: number, serverCursor: string, rejected: Array<{ entityType: string, entityId: string, hlc: HlcTimestamp, code: 'invalid'|'too_large'|'schema'|'conflict', message: string }>, conflicts: Array<{ entityType: string, entityId: string, serverItem: SyncItemV1 }> }`
   - `SyncPullResponseV1`: `{ schemaVersion: 1, serverCursor: string, hasMore: boolean, isEmptyStore: boolean, items: SyncItemV1[] }`
2. **`EncryptedPayloadV1` (Optional Client-Side E2E Encryption):**
   - `{ v: 1, alg: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', saltB64: string, ivB64: string, aad: string, ctB64: string }`
   - `aad` = `UTF8("${entityType}:${entityId}:${hlc}:${state}")` so routing metadata is authenticated against tampering. Key is derived from user passphrase (600,000 PBKDF2-SHA256 iterations) or a random 256-bit recovery key exportable as a 24-word/base32 code for a second device. On missing/wrong key, client enters `locked` sync state (never overwrites local data or advances cursor). Enabling/disabling E2E runs a resumable batched re-encryption migration tracked in `meta`.
3. **`NativeBridgeMessageV1` (Extension ↔ `tabla-bridge` ↔ `TablaCompanion`):**
   - Handshake: `{ protocolVersion: 1, type: 'hello', deviceId, profileLabel, capabilities: { foundationModels: boolean, localEmbeddings: boolean, jevConfigured: boolean, byoLlmConfigured: boolean, icloudAvailable: boolean } }`
   - Chunking (for any payload > 200 KiB, both directions, max chunk `256 KiB`):
     - `chunk.begin`: `{ transferId, messageType, totalBytes, totalChunks, sha256 }`
     - `chunk.data`: `{ transferId, index, dataB64 }`
     - `chunk.commit`: `{ transferId }` → receiver verifies SHA-256 and replies `chunk.ack { transferId }` or `chunk.error { transferId, code, message }`.
   - Domain messages: `library.syncSnapshot` (chunked), `library.delta` (ext → comp), `library.remoteDelta` (comp → ext, chunked, carries `FolderSyncV1` inbound ops), `ai.suggestSpaceName`, `ai.suggestMoves`, `ai.reorganize`, `search.semantic`, `mcp.request`, `mcp.response`, `error { id, code: 'ERR_FRAME_TOO_LARGE'|'ERR_SCHEMA_VERSION'|'ERR_UNAVAILABLE'|'ERR_TIMEOUT', message }`.
4. **`FolderSyncV1` (Bidirectional Local Folder & iCloud Drive):**
   - Layout inside chosen folder: `manifest.json` (`{ schemaVersion: 1, devices: Record<deviceId, { label, lastSeenAt }> }`), `ops/<deviceId>.jsonl` (each device appends ONLY to its own file — zero cross-device clobber or iCloud conflict copies), `snapshots/<deviceId>-latest.json` (compacted atomic rename). Every reader merges all `ops/*.jsonl` by HLC.
5. **`ShareBundleV1` (Read-Only Space Sharing):**
   - `{ schemaVersion: 1, shareId: string, title: string, description?: string, createdAt: number, expiresAt?: number, spaces: Array<{ title: string, color: SpaceColor, tabs: Array<{ title: string, url: string }>, resourceSections: Array<{ title: string, description?: string, resources: Array<{ title: string, url: string, description?: string }> }> }> }`
6. **`SwRpc` (UI ↔ Service Worker):**
   - Discriminated union: `GET_STATE`, `SWITCH_SPACE`, `ADOPT_WINDOW`, `CLOSE_SPACE`, `CREATE_SPACE`, `UPDATE_SPACE`, `ARCHIVE_SPACE`, `DELETE_SPACE`, `MOVE_TABS`, `CLOSE_TABS`, `SUSPEND_TABS`, `SAVE_RESOURCES`, `RESTORE_SNAPSHOT`, `UNDO_BATCH`, `IMPORT_WORKONA`, `EXPORT_BACKUP`, `RESTORE_BACKUP`, `SEARCH_QUERY`, `SYNC_NOW`, `CREATE_SHARE`, `LIST_SHARES`, `REVOKE_SHARE`, `UPDATE_SETTINGS`.
7. **`McpTools` (`tabla-mcp`):**
   - `tabla_list_spaces({ includeArchived?: boolean, groupId?: string })`
   - `tabla_search({ query: string, scope?: ('tabs'|'resources'|'snapshots'|'archived')[], limit?: number })`
   - `tabla_get_space({ spaceId: string })`
   - `tabla_propose_organization({ spaceIds?: string[], mode: 'auto-name'|'move-misplaced'|'reorganize' })`
   - `tabla_apply_changes({ ops: McpWriteOp[], proposalId?: string, confirmToken?: string })`
   - `tabla_restore_snapshot({ spaceId: string, snapshotId: string, tabIds?: string[], proposalId?: string, confirmToken?: string })`
   - `tabla_undo_batch({ batchId: string })`

### 7.3 Main Flows Step by Step

#### Flow A: Clean Window ↔ Space Switch (`'vault'` Default + `'close'` Opt-In)
1. UI sends `SWITCH_SPACE { windowId, targetSpaceId, openInNewWindow? }` to SW under Web Lock `tabla:win:<windowId>` (with ascending `windowId` lock ordering for cross-window `MOVE_TABS` and `SWITCH_QUEUE_WATCHDOG_MS = 30_000`).
2. **Already-Open & Unbound Ad-Hoc Window Rules:**
   - If `targetSpaceId` is already bound to another live `otherWindowId` and `!openInNewWindow`, call `chrome.windows.update(otherWindowId, { focused: true })` and return cleanly.
   - If `windowId` is currently unbound and holds non-fixture, non-new-tab tabs: **auto-capture, persist, snapshot, and sync it as an open Untitled Space** (`isTemporary: true`, smart fallback label `domain + N`), then open `targetSpaceId` in a **new window** (`openInNewWindow = true`) so the user's current ad-hoc Space stays open and never loses tabs.
3. **Per-Window Queue, Fence & Rewrite Epoch:** Collapse rapid intermediate clicks on `windowId` to latest target; bump `rewriteEpoch` (aborting stale mid-flight autosaves); persist forward-op entry in `undoJournal` + `WalEntry(status: 'pending')`; create `fencesByWindow[windowId] = { opId, expectedCreatedTabIds, expectedRemovedTabIds, expectedGroupUpdates, expectedActivations, startedAt }`. Handle `tabs.onReplaced` atomically across fences, WAL, `WindowBinding`, Vault map, and suspender.
4. **Window Fixtures & Protected Tabs:** `isWindowFixture(tab)` excludes Pinned Home Tab, Vault sentinel, window-scoped pins, and parked tabs of other Spaces from Space snapshots, shrink diffs, and removal.
   - In **`'vault'` mode (default)**: persist Space state to IndexedDB *first*, ensure minimized Vault window exists (`vault.html` pinned sentinel at index 0), and `chrome.tabs.move` outgoing non-fixture Space tabs into the Vault window (preserving live state, scroll, forms, and audio; flagging any audible space with `🔊` in sidebar). If user later closes Vault window in Dock, zero data is lost — Space stays saved in IDB and reopens from snapshot next click.
   - In **`'close'` mode (opt-in)**: park `audible`/`keepRunning` (`autoDiscardable: false`, `PARKED_SOUND_GRACE_MIN = 5` via `chrome.alarms`) into a collapsed native tab group with zero-width marker suffix (`meta.parkedTabs`), and close normal outgoing tabs after target materialization.
5. **Restore / Materialize Target Space:**
   - If `targetSpaceId` tabs are currently live in the Vault (`switchMode: 'vault'`), move them out via `chrome.tabs.move` into `windowId` and re-assert `tabGroups` ULIDs, pinned state (deduping existing window-scoped pins), and Home Tab (reloading Home Tab if `frozen`/`discarded`/`unloaded` and unpinning any duplicate Home Tabs).
   - Otherwise materialize from IDB (validated through `isRestorableUrl()`): ≤30 tabs load inactive and are discarded **only after `tabs.onUpdated` commits a non-`about:blank` URL** (8 s fallback); >30 tabs materialize active tab + 15 neighbors keeping `tabGroups`/`splitViewPairId` atomic (`deferredTabIds` remain `"not loaded yet"`). Create an anchor tab if Space has 0 tabs (and on `MOVE_TABS`/`CLOSE_TABS` when a move would empty a window).
6. **Pre-Close Re-Check, Individual Removal & Drag-Lock Retry:** Before removing outgoing tabs (`'close'` mode), re-read each tab's `pendingUrl || url` and spare/reconcile any tab the user just navigated; remove remaining tabs one-by-one (`Promise.allSettled`). On transient `/cannot be edited right now|user may be dragging/`, retry 3× (`100/200/300 ms`) + alarm fallback before entering `PartialRecovery`. Swallow `"browser is shutting down"` errors silently leaving WAL `pending`.
7. **Settle & Reconcile:** Hold fence for `400 ms` quiet; reconcile any non-fenced user tabs, update `WindowBinding`, mark WAL `committed`, emit `STATE_PATCH`, and show 8 s Undo toast.

#### Flow B: Startup (`B1`), Extension Reload (`B2`), Reopened Windows & Shutdown Burst
- **B1 (Browser Startup — `runtime.onStartup`):** Mark all `normal` non-incognito windows `restoring`; persist `{ restoreStartedAt, lastTabEventAt }` in `storage.session` + `chrome.alarms` (checked at top of every handler — never volatile `setTimeout`); freeze all persistence for `4000–10000 ms` (`recoveryPending` on timeout). Skip any window the user manually acts on during recovery. Exclude `vault.html` sentinel window via `vaultWindowId`. Compute global 1:1 bipartite assignment over `(window × Space)` using `pinned + strictUrlKey` from `pendingUrl || url`, requiring `|W∩M| ≥ min(3, |M|)`, `|W∩M|/|W| ≥ 0.80`, and `|W∩M|/|M_materialized| ≥ 0.50` (one dragged-out tab never hijacks a Space). Re-arm B1 if `onInstalled` ran before `onStartup`.
- **B2 (Extension Reload / Update / SW Wake without `onStartup`):** Never treat empty `storage.session` or `onInstalled:install` as browser restart or first run (first run keys strictly on missing IDB `meta.deviceId`). Verify live `lastWindowId` + `materializedTabIds` directly and resume immediately with zero quiet delay.
- **Reopened Windows (`windows.onCreated` outside startup):** Re-run global matching at +1 s and +4 s with stricter `0.80` coverage so `Ctrl+Shift+T` re-binds cleanly.
- **OS-Shutdown Burst Freeze (Invariant 11):** On first `tabs.onRemoved{isWindowClosing}`, freeze `windowBindings` and open-Space flags for `30 s` so quitting Chrome never unbinds or marks open Spaces closed one window at a time.

#### Flow C: Native Messaging, Companion AI, Standalone BYO/Jev, Folder Sync & MCP
- Extension connects to `com.pragnyalabs.tabla` with exponential backoff (`1s → 30s`); exchanges `protocolVersion: 1` and capabilities; transfers `≥200 KiB` payloads via chunked SHA-256 framing.
- **Hybrid AI:** When Mac companion is connected, AI actions route through `TablaCompanion` (`FoundationModels` / `NLContextualEmbedding` + RRF `k=60` / TypeSafe Jev / `constella`). When disconnected or on non-Mac OS, users can configure direct BYO LLM / TypeSafe Jev keys in extension Settings (requesting `optional_host_permissions` on key save) with explicit model/provider disclosure.
- **Bidirectional Folder Sync & Outbox:** Companion watches `ops/*.jsonl` (`DispatchSource`/FSEvents) and pushes `library.remoteDelta` to SW; extension syncs via `pushedHlc` CAS outbox, halt-on-reject chunks, exponential retry (`2s → 60s ±20%`, `Retry-After`, 5×5xx slow-probe), and `sessionEpoch` guards.
- **MCP Approval Flow:** Bulk (>5 tabs) or destructive/restore ops create a 5-min `proposalId` bound to `(diffHash, currentLibraryHlc)` requiring native `TablaCompanion` approval before returning a 7-day forward-op `batchId`.

#### Flow D: Rust Sync & Zero-Knowledge Share Server (`tabla.pragnyalabs.com`)
- Auth: Bearer token verified via constant-time SHA-256 against `TABLA_AUTH_TOKEN_HASH` in `/home/agent/apps/tabla/.env` (chmod 600); fail closed on startup if missing/invalid.
- Body limits: Both nginx (`client_max_body_size 6m`) and Axum (`DefaultBodyLimit::max(6 * 1024 * 1024)` on `/api/v1/shares` and `/api/v1/sync/push`; `1 MiB` default elsewhere) align; UI handles 413 cleanly.
- Rate limiting: `POST /s/:token/unlock` enforces `5 req / 10 min` keyed on `(X-Real-IP, shareToken)`.
- **Zero-Knowledge Share Creation & 1-Click Import:** Client encrypts `ShareBundleV1` with a random 256-bit AES-256-GCM key before `POST /api/v1/shares`; server returns `/s/<token>` and client constructs `/s/<token>#k=<base64url-key>` (fragment never leaves browser). `/s/<token>` serves a static zero-knowledge decryptor page (`Cache-Control: no-transform, private`) that decrypts in-browser from `location.hash`, renders the Light/Dark preview, verifies user click + Zod schema + `isRestorableUrl()`, and posts to `share-bridge.content.ts` (which dynamically re-syncs optional custom-origin registrations on `onInstalled`/`onStartup`/`permissions.onAdded/onRemoved`; `storage.session` stays `TRUSTED_CONTEXTS`-only). Falls back to `.tabla-share.json` download when extension is absent.

### 7.4 Configuration & Constants (`packages/shared-schema/src/constants.ts`)

| Constant | Default | Purpose |
|---|---|---|
| `SCHEMA_VERSION` | `1` | Checked on DB open, backups, sync, bridge |
| `MAX_SNAPSHOTS_PER_SPACE` | `500` | Coalesced local snapshots per Space |
| `SNAPSHOT_COALESCE_MIN` | `5` | Min minutes between routine autosave snapshots (unless delta ≥3 tabs) |
| `UNDO_RETENTION_DAYS` | `7` | Pinned `undoJournal` retention (exempt from `versions` pruning) |
| `MASS_SHRINK_PERCENT` / `ABS_TABS` | `0.30` / `20` | Compared against **materialized** tab count only |
| `SWITCH_FENCE_SETTLE_MS` | `400` | Per-window fence quiet period |
| `STARTUP_QUIET_MS` / `MAX_MS` | `4000` / `10000` | Startup quiet window; timeout enters `recoveryPending` |
| `SAVE_DEBOUNCE_MS` | `1500` | Routine tab mutation debounce |
| `SWITCH_QUEUE_WATCHDOG_MS` / `SHUTDOWN_FREEZE_MS` | `30_000` / `30_000` | Per-window queue timeout; OS-shutdown burst freeze |
| `REBIND_MIN_OVERLAP` / `CONT` / `COV` | `3` / `0.80` / `0.50` (`0.80` post-boot) | Two-sided global 1:1 re-bind thresholds |
| `PARKED_SOUND_GRACE_MIN` | `5` | Audible-only parked tab grace in `'close'` mode |
| `SYNC_RETRY_BASE_MS` / `MAX_MS` | `2000` / `60_000` | Exponential backoff (±20% jitter) + 5×5xx slow-probe |
| `SUSPEND_KEEP_RECENT_COUNT` | `25` | Default auto-suspender threshold |
| `LAZY_MATERIALIZE_THRESHOLD` | `30` | Active + 15 neighbors (atomic with groups/splits) |
| `BRIDGE_CHUNK_BYTES` | `262_144` | 256 KiB chunk size for Native Messaging |
| `SYNC_PUSH_MAX_BYTES` | `1_048_576` | 1 MiB encoded batch cap per `/api/v1/sync/push` |
| `SHARE_MAX_PAYLOAD_BYTES` / `HTTP_BODY_LIMIT` | `5_242_880` / `6_291_456` | 5 MiB logical share / 6 MiB nginx + Axum HTTP cap |
| `SHARE_UNLOCK_RATE_LIMIT` | `5 / 10 min` | Keyed by `(X-Real-IP, shareToken)` |
| `MCP_CONFIRM_THRESHOLD_TABS` | `5` | >5 tabs or any destructive action requires confirmation |
| `RRF_K` / `JEV_ACCEPT_THRESHOLD` / `JEV_SMOKE_BUDGET_USD` | `60` / `0.80` / `0.10` | Hybrid search & AI cost guards |

---

## 8. UI Brief

Grounded in Workona's workspace model as **inspiration** (`03-workona-videos-keyframes.md`, `04-comet-live-workona-audit.md`) — reimagined with **fresh eyes** (`~/.agents/design-ui.md`, `impeccable`, `mobbin`). Phase 1 verifies `PRODUCT.md` & creates `DESIGN.md`, then produces **2–3 genuinely distinct design directions** with Playwright screenshots (`1440×900` Pinned Home Tab 3-pane and `390×844` Side Panel) for the owner to choose before building.

### 8.1 Screens & What Each Shows
1. **Main Workspace Shell (Pinned Home Tab `1440×900` Default & Opt-In Side Panel `390×844`):** Left Space sidebar (Open Spaces grouped on top by default, including auto-persisted `"Untitled"` ad-hoc Spaces with smart `domain + N` fallback & 1-click Rename; Space Groups; configurable link counts; `🔊` badge if playing audio in Vault; hover tab-peek popover with 1-click close; drag-and-drop `"Drop here to create a new Space"`; Archive; Settings `⚙`; Shortcuts `?`; Sync/Backup status dot). Space Header (accent bar, title/`Untitled`, 3-state autosave indicator, AI Suggest Name when companion or BYO key configured, Share, `⋮`). Open Tabs Card (`⟲ History`, `⋮` menu, virtualized ~34 px rows with quiet status cues: dimmed/`⏸` discarded, `○` not-loaded-yet lazy row with 1-click load, `🔊` audible, `📌` pinned, filled bookmark if saved, `×N` duplicate badge, hover `⋮⋮` + 4 actions, multi-select toolbar + Move popover + 8 s Undo toast). Saved Resources Card (collapsible sections, inline edit, `Open all`/`Close all`/`Open only`, middle-click opens in background, blue left bar + `– open`).
2. **Universal Search (`⌥S`) & Quick Space Switcher (`⌥A`):** At 1440 px: centered modal (`~480 px`). At 390 px (Side Panel): full-width top-docked overlay drawer with sticky input, filter chips (`tabs ×`, `saved ×`, `snapshots ×`, `history ×`, `archived ×`), MRU list on empty query + local `openCount`/`lastOpenedAt` frecency boost, IME `isComposing` Enter guard, Space-colored pills + `– open`, `Return` (focus existing) vs `⌘Return` (new copy), `Hybrid` badge when companion semantic embeddings active.
3. **Quick Save/Move Popover (`⌥D` macOS / `Alt+T` Win):** Compact overlay inside Side Panel / Home Tab with current tab favicon, editable title, Space type-ahead combobox, Resource Section picker, `"Save as resource"` toggle.
4. **Snapshot History (`⟲ Previously Open`) & 7-Day Undo Drawer:** Two tabs: **Snapshots** (stepper `◀◀ older` / relative time / `▶▶ newer`, per-tab checkboxes, diff tint, **Restore N tabs**) and **Recent Actions (7d)** (durable undo list for adoptions, switches, bulk moves, imports, MCP batches).
5. **Settings Modal (Always Editable — Never Context-Locked):** `General & Host` (Pinned Home Tab default vs Side Panel opt-in; Minimized Vault Window default vs Close-on-Switch opt-in), `Tab Management`, `Tab Suspender`, `Shortcuts`, `Import / Export` (Workona JSON Import, Tabla Backup Export & **"Restore from Tabla Backup"**), `Sync & Backups` (Downloads status, Local/iCloud Folder, Hetzner server, Google Drive OAuth Client ID, E2E Encryption passphrase/recovery key), `AI & Companion` (Mac Companion Apple Intelligence + standalone extension BYO LLM / TypeSafe Jev keys).
6. **Workona Import Wizard & Duplicate Cleanup Preview** + **Zero-Knowledge Client-Decrypting Share Page (`/s/<token>#k=...`)** + **macOS Menu Bar & Approval Sheet (Phase 2)** + **iOS Views & Share Extension (Phase 4)**. Note: Destructive UI confirms (`Delete Space`, `Empty Archive`, `Restore Snapshot`) capture `{targetIds, libraryHlc}` and validate HLC freshness before executing.

### 8.2 Component Map
`AppShell` → `SpaceSidebar` (`VirtualizedSpaceList`, `SpaceRow`, `SpaceHoverPeek`, `DropToCreateZone`) + `SpaceWorkspace` (`SpaceHeader`, `AutosaveBadge`, `TabsCard` [`VirtualizedTabList`, `TabRow`, `SelectionToolbar`, `MoveTabPopover`], `ResourcesCard` [`ResourceSection`, `ResourceRow`]) + shadcn/ui Base UI overlays (`UniversalSearchModal`, `QuickSaveMovePopover`, `HistoryRestoreDrawer`, `DuplicatePreviewModal`, `SettingsModal`, `WorkonaImportModal`, `ShareSpaceModal`, `ShortcutsSheet`, `UndoToast`).

### 8.3 Visual Tokens (Light & Dark, `tokens.css`)
- **Typography (SIL OFL — bundled, MIT-repo safe):** `IBM Plex Sans` (UI) + `IBM Plex Mono` (shortcuts, counts, timestamps) with `tabular-nums`. *(Satoshi dropped due to ITF Free Font License repo-bundling restriction.)*
- **Surfaces:** Warm-neutral Light (`--bg-canvas: #FAFAFA`, `--bg-surface: #FFFFFF`, `--bg-sidebar: #F4F4F5`, `--border-subtle: #E4E4E7`, `--text-primary: #18181B`, `--text-muted: #71717A`) and calm Charcoal Dark (`--bg-canvas: #111214`, `--bg-surface: #18191D`, `--bg-sidebar: #141518`, `--border-subtle: #27272A`, `--text-primary: #F4F4F5`, `--text-muted: #A1A1AA`).
- **Space Accent Palette (7 Workona-compatible + neutral, WCAG AA):** `red`, `purple`, `orange`, `green`, `magenta`, `teal`, `blue`, `neutral`.
- **Semantic Status:** `--status-open` (blue bar), `--status-suspended` (55% opacity + `⏸`), `--status-lazy` (dashed/hollow `○` + muted title), `--status-audible` (emerald glyph), `--status-warning` (amber), `--status-danger` (red).
- **Motion:** Restrained (`120–180 ms` ease-out, zero animation on keyboard arrows, `prefers-reduced-motion`).

### 8.4 State Matrix

| State | Applies? | Specifics |
|---|---|---|
| **Loading** | Applies | Skeleton rows (<100 ms); spinner on Workona parse (>500 ms) and sync pull; `recoveryPending` pill during slow browser restore. |
| **Empty** | Applies | First-run non-destructive banner; empty Space ("Start browsing, or restore previous tabs"); empty Resources; empty Search. |
| **Error & Retry** | Applies | Invalid JSON; Downloads backup interrupted ("Ask where to save" warning + "Download backup now"); Bridge mirror failed; Sync offline/401/413/E2E-locked (non-blocking banner, local work uninterrupted); Share passcode invalid / 429 cooldown. |
| **Partial Data** | Applies | Archived Space with no `color` → neutral dot; `title === url` → domain label; missing favicon → `/_favicon/` or globe glyph; `file://`/`chrome://` warning badge; lazy `"not loaded yet"` tab rows. |
| **Disabled** | Applies | AI actions disabled with tooltip when Mac companion absent; "Restore" disabled when 0 checkboxes selected. |
| **Focus & Keyboard** | Applies | 2 px focus ring; roving tabindex; full keyboard nav in `⌥S`/`⌥A`/`⌥D`/Settings/History; single-key accelerators disabled in text inputs. |
| **Long Text** | Applies | 503-char titles, 2,048-char URLs, emoji/CJK, 73-Space groups: single-line `truncate` + tooltip, fixed virtualized row height. |
| **390 px & 1440 px** | Applies | 390 px: drawer sidebar, stacked Tabs→Resources, top-docked search sheet, 44 px touch targets on mobile share page. 1440 px: 240 px fixed sidebar, two-column Tabs | Resources. |
| **In-flight & After Success** | Applies | Duplicate click on switching Space disabled; 8 s Undo toast + 7-day Undo drawer entry; Share copy confirmation. |
| **Live Updates Without Flicker** | Applies | Granular `STATE_PATCH` keyed by stable Tabla ULID inside `@tanstack/react-virtual`; never resets scroll or steals focus. |

### 8.5 Async Flow State Maps & Impossible Combinations

1. **Space Switch Flow (Per-Window):** `Idle` → `Queued` → `WalPending` → `FencedMutating` → `Settling (400 ms)` → `Idle` | `PartialRecovery` (on API rejection) | `WalRecovering` (on SW wake).
   - **Must never happen:** (a) Two concurrent switches on the same `windowId`; (b) Window A's fence clobbering Window B's fence; (c) User's newly created tab during settle silently dropped; (d) Last tab of a window closed before a live target/anchor tab exists.
   - **Checks:** Fake-`chrome` tests for overlapping 2-window switches, user tab creation/navigation during settle, injected `tabs.group`/`tabs.remove` rejections, and SW wake with pending WAL.
2. **Sync Push/Pull & E2E Flow:** `Idle` → `Locked (needs key)` | (`Pulling` → `Merging` → (`MassShrinkWarning`) → `Pushing` → `Synced` | `ErrorOffline`).
   - **Must never happen:** (a) Empty/partial server response deleting local data; (b) Locked/wrong-key client advancing cursor or overwriting data; (c) Plaintext titles/URLs sent when E2E is ON.
   - **Checks:** Cross-language convergence tests + wrong-key/tamper/empty-server unit tests.
3. **Share Unlock & Import Flow (`/s/:token`):** `Locked` → `Submitting` → `Unlocked` | `InvalidPasscode` | `RateLimited (429)` | `Expired (410)` | `Revoked (404)`.
   - **Must never happen:** Private `sync_entities` returned on `/s/:token`; one IP's 429 blocking another IP; forged `postMessage` from an unconfigured origin importing tabs.
   - **Checks:** Rust integration tests (two `X-Real-IP` headers, DB isolation) + Playwright click-import & forged-origin tests.

### 8.6 Tester Screen & State Checklist
- Playwright 390×844 (`sidepanel.html` in 390 px viewport tab) & 1440×900 (`home.html`), Light & Dark (including all 2–3 fresh-eyes design variants during `design`): First-run empty state, Populated 450-Space default & 608-Space stress state, Untitled ad-hoc Space badge + rename, Vault `🔊` audio badge, Space hover-peek, Multi-select + Move + Undo toast, Per-tab cues (discarded / lazy not-loaded / audible / pinned / duplicate), `⟲ History` + 7-day forward Undo tab, `⌥S` Search (with IME `isComposing` guard), `⌥D` Quick Save/Move, Context-free Settings, Workona Import + Duplicate Cleanup, Downloads backup interrupted warning, Mass-shrink banner, and `https://tabla.pragnyalabs.com/s/<token>#k=...` (unlocked E2E decrypt, passcode-locked, expired) at 390 & 1440 px.
- Manual Comet check (1 line): real Pinned Home Tab + Vault switching + toolbar/Side Panel toggle + real `⌥S`/`⌥A`/`⌥N`/`⌥D` OS keystrokes.

---

## 9. Deployment

1. **Extension (Phase 1):** `pnpm --filter extension build` (single clean build; no New Tab override). Pinned `manifest.key` keeps extension ID stable for Native Messaging.
2. **macOS Companion (Phase 2):** `swift build -c release` + `packaging/package_app.sh` (installs `NativeMessagingHosts/com.pragnyalabs.tabla.json` for Comet, Chrome, Brave; prints `claude mcp add` command for `tabla-mcp`).
3. **Rust Sync & Share Server (Phase 3, Hetzner `tabla.pragnyalabs.com`):**
   - Cross-compile `x86_64-unknown-linux-gnu` locally (never heavy Cargo builds on Hetzner).
   - Pick free port via `ssh hetzner-agent 'sudo ss -ltnp | grep LISTEN'` (e.g., `127.0.0.1:8070`).
   - Deploy to `/home/agent/apps/tabla/` with `/home/agent/apps/tabla/.env` (`chmod 600`: `PORT`, `DATABASE_URL=sqlite:///home/agent/apps/tabla/data/tabla.db`, `TABLA_AUTH_TOKEN_HASH`, `PUBLIC_BASE_URL=https://tabla.pragnyalabs.com`).
   - Install `/etc/systemd/system/tabla.service` (`User=agent`, `NoNewPrivileges=true`, `Restart=always`).
   - Run `ssh hetzner-agent 'sudo new-site tabla 8070'`, then add `client_max_body_size 6m;` in the site's 443 nginx block, verify `sudo nginx -t && sudo systemctl reload nginx`, and update `~/.agents/hetzner-server.md`.
4. **iPhone Companion (Phase 4):** Built locally via Xcode / `xcodebuild` for iOS Simulator and owner's device.

---

## 10. Test Strategy

- **TDD Core Logic (Vitest / Swift Testing / Cargo):** HLC field merge & tombstone precedence, URL normalizer, Workona importer (`workona-export.synthetic.json`), Duplicate detector, Per-window `SwitchQueue` & fences, WAL crash + API rejection recovery, Startup >10 s slow-restore `recoveryPending`, 501-save 7-day undo pinning, Lazy 31/40/78-tab restart containment re-binding, Mass-shrink guard (materialized count), Two-profile Downloads isolation & interrupted-backup handling, Suspender exclusions, Chunked 5 MB Native Messaging with disconnect, RRF hybrid fusion, Constella clustering/shortlist, AES-256-GCM E2E crypto (wrong key, tamper, migration), MCP approval binding/replay/stale-HLC, Rust fail-closed auth, two-`X-Real-IP` rate-limit buckets, 413 limits, and iOS Share Extension App Group offline handoff.
- **Real Environment E2E:**
  - **Phase 1:** Headless Chrome for Testing + Playwright: full 608-Space / 7,351-link import & <10 ms search benchmark, 40-tab switch in both Vault (with Vault-close survival) and Close modes & native discard, backup → wipe profile → restore E2E, `onCommand` SW dispatch, 390/1440 Light/Dark screenshots, clean console.
  - **Phase 2:** Real Comet ↔ `tabla-bridge` ↔ `TablaCompanion` 5 MB transfer + live `FoundationModels` ($0) + live Jev smoke test (**<$0.10** hard cap) + extension standalone BYO/Jev mocked tests + live `tabla-mcp` stdio session.
  - **Phase 3:** Live `curl` + Playwright on `https://tabla.pragnyalabs.com` (push/pull, `/s/<token>#k=...` 390/1440 E2E client decrypt preview verifying server DB holds zero plaintext, real 1-click import into fresh extension, forged-origin rejection, independent IP 429 buckets, near-5 MiB & >6 MiB proxy test, latency & RSS RAM report).
  - **Phase 4:** `xcodebuild` + iOS Simulator offline Share Extension → terminated app relaunch → Space presence → reconnect single-copy sync + Light/Dark screenshots.

---

## 11. Running Cost

- Extension, macOS Companion (`FoundationModels`, local embeddings, iCloud Drive, MCP), Hetzner Rust server (existing shared `cx33`), Google Drive `appDataFolder`, and iOS app: **$0.00/month incremental**.
- Optional TypeSafe Jev (`jev-latest`): ~$0.001–$0.01 per shortlisted cached batch (Phase 2 smoke test capped at **<$0.10**).
- Optional BYO LLM API keys: user's own key ($0 if unused).

---

## 12. Risks and Open Points

1. **MV3 SW Termination & Multi-Window Event Races:** Mitigated by building per-window fences + WAL + fake-`chrome` race suite first in Phase 1.
2. **Chrome "Ask where to save" Interrupting Downloads Backup:** Mitigated by `downloads.onChanged` monitoring, clear Sync/Backup dot warning, pause-on-interrupt, and manual Download button.
3. **Cross-Compiling Rust `x86_64-unknown-linux-gnu` from macOS `arm64`:** Use `cargo-zigbuild` or Docker `linux/amd64` locally so Hetzner never runs heavy Cargo builds.
4. **Google Drive `appDataFolder` Live OAuth:** Tested against mocks in Phase 3; live test waits on owner's OAuth Client ID (Decision 0.3).
5. **Cloudflare HTML Rewriting:** Prevented by sending `Cache-Control: no-transform, private` on `/s/:token`.

---

## 13. Size and Build Order (4 Independent Merged PRs)

| Phase / PR | Scope & Exact Module Contracts | Est. Size |
|---|---|---|
| **Phase 1 (PR #1): Core Chromium MV3 Extension MVP** | `packages/shared-schema` (all entities with `fieldHlcs`, HLC, two-tier `strictUrlKey`/`looseUrlKey`, single `isRestorableUrl()`, Workona schema, `SyncEnvelopeV1`, `EncryptedPayloadV1`, `NativeBridgeMessageV1`, `FolderSyncV1`, `ShareBundleV1`, `SwRpc`, `McpTools`, constants, golden fixtures) + `apps/extension` (IndexedDB + `undoJournal` + `wal` + `localFrecency`, Web Locks, Minimized Vault default + Close-on-Switch opt-in, per-window fences + `tabs.onReplaced` + 30 s shutdown freeze + two-sided global 1:1 re-bind, native discard suspender, offscreen profile-isolated Downloads backup + restore, Workona importer + Duplicate Cleanup, MiniSearch + frecency <10 ms, Pinned Home Tab default + opt-in Side Panel sharing `<TablaApp />`, Light/Dark, IBM Plex Sans/Mono, `PRODUCT.md` & `DESIGN.md`). | **Large** |
| **Phase 2 (PR #2): macOS 26 Swift Companion + AI + Semantic Search + Jev + MCP** | `apps/macos-companion` (`TablaCore`, `TablaAI`, `TablaCompanion`, chunked `tabla-bridge`, `tabla-mcp` with `swift-sdk` `1.0.0` + native approval prompt, `FoundationModels`, `NLContextualEmbedding` + RRF, `constella` clustering + `JevClient`, BYO LLM Keychain, bidirectional `FolderSyncV1` local/iCloud) + extension bridge client & AI UI cues. | **Large** |
| **Phase 3 (PR #3): Rust Sync & Share Server (`tabla.pragnyalabs.com`) + Cloud Adapters** | `apps/sync-server` (`axum` + `sqlx` SQLite WAL at `/home/agent/apps/tabla/`, fail-closed bearer auth, `(X-Real-IP, token)` rate limit, 6 MiB nginx/Axum body limit, `/s/<token>` responsive preview) + extension `SyncEngine` (`ServerAdapter`, `GoogleDriveAppDataAdapter` with mocks, `NativeFolderAdapter`, `EncryptedPayloadV1`, `share-bridge.content.ts`). | **Medium** |
| **Phase 4 (PR #4): SwiftUI iPhone Companion App** | `apps/ios` (offline-first SwiftUI app sharing `TablaCore`, `tabla.pragnyalabs.com` sync + `UIDocumentPicker` iCloud folder bookmark, App Group `group.com.pragnyalabs.tabla` Share Extension durable offline intake + idempotent drain). | **Medium** |

---

## 14. Owner Decisions Applied

| Source | Decision | Where Applied |
|---|---|---|
| Owner Morning Overrides (2026-12-18) | Pinned Home Tab default + modular opt-in Side Panel; Minimized Vault Window default (with IDB safety guarantees) + opt-in Close-on-Switch; Untitled ad-hoc windows auto-persisted/synced & target opened in new window; New Tab dropped for v1; Hybrid AI (Mac + extension BYO/Jev keys); Zero-knowledge E2E share links (`/s/<token>#k=...`); keep "Tabla - Tab Manager" for now; 2–3 fresh-eyes UI directions | §0, §§1–2, §4, §7–§10, §13 |
| 5-Repo OSS Implementation Audit (2026-12-18) | 28 clean-room MV3/sync/security hardening items (`05-oss-implementation-audit.md`) | §0, §1 R2–R11, §7.2–§7.4, §8, §10 |
| Plan Decision 2 (Run 1) | Font & density: **Modernized calm density with bundled sans & mono (`IBM Plex Sans` + `IBM Plex Mono`, SIL OFL)** (to be benchmarked alongside fresh-eyes UI directions in Phase 1 `design`) | §8.3 |
| Plan Decision 3 (Run 1) | MCP write gate: **Preview & confirm for bulk (>5 tabs) or destructive actions + 7-day forward-op undo journal** | §1 R9, §7.2.1, §7.3 Flow C |
| Stage 0 Decisions 0.2–0.7 | iCloud Drive folder sync; Google Drive mocks + Settings Client ID; `JEV_API_KEY` <$0.10 smoke cap; `tabla.pragnyalabs.com` public with `/home/agent/apps/tabla/.env`; `verify: false` | §1, §7, §9, §10 |

---

## 15. Plan Check (Reviewer Comments Audit)

Every comment from both cross-model reviewers evaluated from first principles:

1. **[Blocking] Multi-profile Downloads backup clobber (§4.6):** **Accepted.** Comet runs Default + Profile 2 (`knowledge.md`) sharing `~/Downloads`. Added `<profileLabel>-<deviceId8>` subfolder, `deviceId`/`schemaVersion` inside file, and 2-profile isolation test (§1 R2, §4.6, §10).
2. **[Blocking] Native Messaging 1 MiB guard breaks 1.74–4 MB snapshots (§6, §7.3 Flow C):** **Accepted.** Verified `shoulder-angel/Sources/angel-bridge/main.swift:100` exits on `≥1 MiB` and Chrome caps host→extension at 1 MiB. Defined ≤256 KiB chunked framing with SHA-256 checksum, ack, retry, and error envelope + 5 MB loopback disconnect test (§1 R8, §7.2.1, §7.3 Flow C).
3. **[Major] Lazy-open Space (>30 tabs) breaks Jaccard ≥ 0.65 re-binding & triggers shrink guard (§7.3 Flows A–B):** **Accepted.** 16/78 = 0.21 fails Jaccard. Added persisted local `WindowBinding` (`materializedTabIds`, `deferredTabIds`), containment matching (`≥0.80`), deferred exclusion from mass-shrink diffs, `"not loaded yet"` row state, and 31/40/78-tab restart tests (§1 R2, §7.2, §7.3 Flow B, §8.1).
4. **[Major] Downloads backup: `saveAs: false` vs Chrome prompt, no `URL.createObjectURL` in SW, bubble/history, completion & restore (§4.6):** **Accepted.** Added `offscreen` (`Reason.BLOBS`), `downloads.onChanged` completion/interruption monitoring with pause-on-interrupt & UI warning, `prev-good.json` retention, `downloads.erase`, "Restore from Tabla Backup" flow, and backup→wipe→restore Playwright test (§1 R2, §4.6, §7.1, §8.4).
5. **[Major] Playwright cannot fire `chrome.commands.onCommand` or drive native Side Panel chrome (§1 R4, §10):** **Accepted.** Split R4/R6 proof into manifest assertions, SW-target `onCommand` dispatch, Playwright in-app key tests, explicit 390 px tab-viewport note, and 1-line manual Comet check (§1 R4/R6, §8.6).
6. **[Major] One-way folder mirror vs iOS Share Extension & iOS sandbox (§1 R12, §7.3 Flow C):** **Accepted.** Separated one-way Downloads backup from bidirectional `FolderSyncV1` (`ops/<deviceId>.jsonl` + chunked `library.remoteDelta`), and specified `UIDocumentPicker` security-scoped bookmark in App Group `group.com.pragnyalabs.tabla` for iOS (§1 R11–R12, §7.2.1, §7.3 Flow C).
7. **[Major] Missing exact module contracts, `fieldHlcs` on resources/groups, snapshot coalescing, R1 phase scope (§7.2, §13):** **Accepted.** Added §7.2.1 with explicit `SyncEnvelopeV1`, `EncryptedPayloadV1`, `NativeBridgeMessageV1`, `FolderSyncV1`, `ShareBundleV1`, `SwRpc`, and `McpTools`; added `fieldHlcs` to all 6 synced entity types; defined 5-min snapshot coalescing; scoped R1 proof per phase (§1 R1, §7.2, §7.2.1).
8. **[Major] Rate limiter behind nginx/Cloudflare must key on `X-Real-IP` (§7.3 Flow D):** **Accepted.** Verified in `hetzner-server.md` (`00-cloudflare-realip.conf`). Keyed limiter on `(X-Real-IP, shareToken)` with two-IP `cargo test` and live Phase 3 check (§1 R10, §7.3 Flow D, §10).
9. **[Minor] Satoshi font license forbids bundling in public MIT repo (§8.3):** **Accepted.** Dropped Satoshi; standardized on `IBM Plex Sans` + `IBM Plex Mono` (SIL OFL) (§8.3, §14).
10. **[Minor] Synchronous `sidePanel.open()`, 390 px search layout, Windows `Alt+T` (§1 R4, §4.4, §8.1):** **Accepted.** Specified synchronous `sidePanel.open()` before any `await`, 390 px top-docked search drawer, and `Alt+T` on Windows/Linux matching Workona (§1 R4, §4.4, §8.1).
11. **[Minor] Already-open target Space & user tab created during 400 ms settle (§7.3 Flow A):** **Accepted.** Focuses existing window by default (`⌘`-click overrides) and reconciles non-expected user tabs when per-window fence lifts (§7.3 Flow A, §8.5).
12. **[Minor] Manifest permissions (`favicon`, `identity`, `offscreen`, `scripting`) & self-hosted share bridge (§7.1, §7.3 Flow D):** **Accepted.** Listed complete MV3 permissions in §7.1 and dynamic `scripting.registerContentScripts` for self-hosted share origins (§7.1, §7.3 Flow D).
13. **[Minor] R1–R16 vs R12, server `.env` path, Swift 6.2.3+, drop server `aes-gcm`, single tombstone store (§1, §5, §7.2, §9):** **Accepted.** Fixed range to R1–R13, standardized `/home/agent/apps/tabla/.env`, verified local Swift `6.4.4` and documented `6.2.3+` minimum, dropped server `aes-gcm`, and consolidated tombstones to `state: 2` on each store (§1, §5, §7.2, §9).
14. **[Blocking] Single `activeFence` breaks concurrent 2-window switches & drops user edits (§7.2, §7.3 Flow A):** **Accepted.** Replaced with `fencesByWindow[windowId]` tracking expected tab IDs so concurrent windows never collide and unrelated user edits are reconciled (§7.3 Flow A, §8.5).
15. **[Blocking] Lazy-open restart re-bind fails Jaccard at 31/40/78 tabs (§7.3 Flows A–B):** **Accepted.** Same root fix as #3: persisted `WindowBinding.materializedUrlMultiset` + containment matching + unique-match guard (§7.2, §7.3 Flow B).
16. **[Blocking] Startup 10 s cap only paused removals, allowing partial autosave (§7.3 Flow B):** **Accepted.** Blocked *all* persistence for restoring windows; timeout enters `recoveryPending` keeping last known-good revision intact + >10 s slow-restore test (§1 R2, §7.3 Flow B, §10).
17. **[Blocking] 500-snapshot FIFO pruning can evict 7-day undo targets (§7.2–§7.4):** **Accepted.** Separated 7-day pinned `undoJournal` (full reversible preimages, exempt from `versions` FIFO pruning) and exposed it in History drawer (§7.2, §8.1, §10).
18. **[Blocking] External backup needs first-save trigger, `prev-good.json`, completion check & restore path (§4.6, §7.4):** **Accepted.** Same root fix as #4: first-save + hourly trigger, `prev-good.json`, `downloads.onChanged` completion gate, and "Restore from Tabla Backup" (§1 R2, §4.6).
19. **[Blocking] 1 MiB native bridge guard fails 1.9 MB+ 6,729-tab payload (§6, §7.3 Flow C):** **Accepted.** Same root fix as #2: ≤256 KiB chunked protocol with verification, ack, retry, and 5 MB real-relay test (§7.2.1, §7.3 Flow C).
20. **[Blocking] Missing `fieldHlcs` on 3 entity types & unspecified HLC/cursor/tombstone convergence (§4.9, §7.2, §7.3 Flow D):** **Accepted.** Added `fieldHlcs` to all 6 synced entities plus explicit tombstone precedence, deterministic tie-breaking, idempotent push, atomic cursor advance, and cross-language convergence tests (§7.2, §10).
21. **[Blocking] Folder sync lacked inbound companion→extension path (§7.3 Flow C, §13):** **Accepted.** Same root fix as #6: bidirectional `FolderSyncV1` + `library.remoteDelta` (§7.2.1, §7.3 Flow C).
22. **[Major] Encrypted sync lacked envelope, key transfer, AAD, locked state & migration (§7.3 Flow D, §8.5):** **Accepted.** Defined `EncryptedPayloadV1` (PBKDF2-SHA256 / 256-bit recovery key, AES-256-GCM, AAD metadata binding, `locked` state, resumable migration, cross-language vectors) (§7.2.1, §8.5, §10).
23. **[Major] Share `window.postMessage` lacked content-script receiver & schema validation (§7.1, §7.3 Flow D):** **Accepted.** Added `entrypoints/share-bridge.content.ts` with origin/gesture/Zod/scheme validation and fresh ULID minting (§7.1, §7.3 Flow D, §10).
24. **[Major] Nginx (`1m`) & Axum (`2 MB`) default body limits conflict with 5 MiB share cap (§7.4, §9):** **Accepted.** Aligned both nginx (`client_max_body_size 6m`) and Axum (`6 MiB` on upload routes), batched sync pushes to `≤1 MiB`, and added proxy limit tests (§7.3 Flow D, §7.4, §9.3, §10).
25. **[Major] MCP approval policy inconsistent across restore/undo & lacked trusted confirmation surface (§1 R9, §7.3 Flow C):** **Accepted.** Unified policy (>5 tabs or any destructive/restore action) across all write tools, bound single-use 5-min `proposalId` to `(diffHash, currentLibraryHlc)` with native `TablaCompanion` approval prompt, and added `tabla_undo_batch` (§1 R9, §7.2.1, §7.3 Flow C).
26. **[Major] PiP omission & Chrome 155+ `createSplit` / group preservation across lazy cutoff (§1, §7.3 Flow A):** **Accepted.** Documented honest `Keep Running` fallback for muted PiP (no content-script-free Chrome PiP API), feature-detected `createSplit` (155+) with adjacent fallback (130–154), and kept groups/splits atomic across lazy boundary (§1 R3, §7.3 Flow A).
27. **[Major] Ordinary Chrome API switch failures (worker alive) lacked recovery transition (§7.3 Flow A, §8.5):** **Accepted.** Added explicit `PartialRecovery` abort/reconcile transition and live-target verification before removal, with injected failure tests (§7.3 Flow A, §8.5, §10).
28. **[Major] Independent 4-PR compatibility & IndexedDB upgrade/future-version policy (§1, §7, §13):** **Accepted.** Added **R13**, transactional DB migrations, and refusal of unsupported future `schemaVersion` without data loss (§1 R13, §7.2).
29. **[Major] iOS Share Extension offline handoff & terminated-app proof (§1 R12, §10):** **Accepted.** Specified App Group `group.com.pragnyalabs.tabla` atomic `ShareIntakeItem` queue, idempotent drain on launch, error/retry UI, and offline share → relaunch → sync convergence E2E (§1 R12, §10).
30. **[Major] Browser shortcut dispatch & `build:newtab` verification (§1 R4/R6, §10):** **Accepted.** Verified both manifests, SW-target `onCommand` dispatch, real New Tab check on both builds, and manual Comet check (§1 R4/R6, §10).
31. **[Minor] Requirement ID range & 450 vs 608 Workona import counts (§1, §10):** **Accepted.** Fixed range to R1–R13 and separated default import (450 Spaces) from full-retention stress run (608 Spaces) (§1 R5).
32. **[Minor] Swift toolchain `6.0` vs `6.2.3+` / local `6.4.4` (§5, §7.1):** **Accepted.** Verified local Swift `6.4.4` via `swift --version`; updated `swift-tools-version: 6.2` (`6.2.3+` min for `swift-sdk` `1.0.0`) (§5, §7.1).
33. **[Minor] Server `.env` path mismatch (`~/apps/tabla/.env` vs `tabla-sync/.env`) & fail-closed auth (§7.3, §9):** **Accepted.** Standardized on `/home/agent/apps/tabla/.env` and fail-closed startup on missing hash (§1 R10, §7.3 Flow D, §9.3).
34. **[Minor] §3 Must Not Break `OVERNIGHT_DECISIONS.md` diff & gitignored log PII check:** **Accepted.** Added explicit §§1–2 preservation check and synthetic PII sentinel scan over actual captured logs & release zips (§3).

---

## Not Verified in This Plan Step

- No code was built or executed (repo is docs-only).
- Live Hetzner listening ports (`sudo ss -ltnp`) and CodeRabbit CLI login status were not queried in this step; Phase 3 will run `Look before you change` before picking the exact localhost port.
- Exact Swift 6 `@Generable` signatures for macOS 26 `FoundationModels` and `modelcontextprotocol/swift-sdk` `1.0.0` APIs will be checked against Context7/DeepWiki at the start of Phase 2.
- Metered research spend in this plan & revision step: **$0.00**.
