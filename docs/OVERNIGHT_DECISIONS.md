# Tabla - Tab Manager: Overnight Autonomous Decisions & Morning Report

**Run Date:** 2026-12-17 / 2026-12-18  
**Repository:** `sreenivasanac/tabla-tab-manager` (public, MIT)  
**Target Self-Hosted Server:** `https://tabla.pragnyalabs.com` (Hetzner `x86_64` Ubuntu 24.04.4 LTS)  
**Execution Mode:** Owner asleep — autonomous execution through T3 Code Harness (`design-doc` + 4 `full` phased runs with `autopilot: true` and `claude-fable-5-2` medium builder).

---

## 1. Confirmed Owner Requirements & Clarifying Answers (Pre-Sleep Baseline)

Recorded before autonomous overnight execution began (A1–A8):
- **A1 (Core Model):** Full Workona model — each browser window maps to one Space (switching swaps open tabs cleanly) + saved Resource sections per Space + Space Groups in sidebar (Open Spaces grouped at top by default, configurable link counts) + optional Chrome Side Panel & optional New Tab page.
- **A2 (Sharing):** Google Drive-style read-only shareable link (hosted on sync server, optional expiry/passcode) with responsive web preview + 1-click Import into Tabla.
- **A3 (Visual Direction):** Workona-familiar layout, modernized & faster (left Space sidebar, open tabs + saved resources list, top universal search), light + dark mode, highly configurable.
- **A4 (Architecture):** Modular stack — fast TypeScript MV3 Chromium extension (+ Rust/WASM where beneficial) + optional Swift macOS 26 companion (Apple Intelligence `FoundationModels`, local MCP server, iCloud) + lightweight Rust sync & share server on Hetzner.
- **A5 (Sync & Safety Guarantee):** *"Users should NEVER lose their saved tabs in Tabla, unless they delete it themselves."* Local persistence & local folder/JSON sync ALWAYS present; owner uses Hetzner server + local machine folder/JSON sync; other users can choose self-hosted server, local folder/JSON sync, Google Drive AppData OAuth, or iCloud via Mac/iOS companion, with optional E2E encryption.
- **A6 (AI & Search):** Local-first $0 default (macOS 26 Apple Intelligence + local embeddings for hybrid keyword + semantic search) + optional BYO LLM keys, TypeSafe Jev (System-1 fast classification), and Claude Code MCP.
- **A7 (Naming, Repo & Subdomain):** `Tabla - Tab Manager`, public GitHub repo `sreenivasanac/tabla-tab-manager` (MIT), sync/share hosted at `tabla.pragnyalabs.com`.
- **A8 (Build Strategy):** Stage 0 deep research first, followed by phased T3 Code harness runs (`design-doc` → Extension MVP → Mac Companion/AI/MCP → Sync/Share → iPhone App) with `claude-fable-5-2` (medium) as builder.
- **Explicitly Excluded:** Automations, Space Templates, Auto-create app content/spaces, Docs, Notes, Chat, Tasks, Teams/Clients, Connected apps/plugins/default apps.

---

## 2. Stage 0 Decisions & Setup (Before Harness Runs)

### Decision 0.1 — Override Harness `risk` Role Model (`gpt-6.2-astra` → `gpt-6.3-astra`)
- **Context:** `~/.t3/harness/models/default.json` configures the `risk` role (also used as fallback for `planReview2` in `design-doc` and `review2` on high-risk builds) as `codex / gpt-6.2-astra`, which is absent from the active Codex model list (`gpt-6.3-astra`, `gpt-6.2-sol`).
- **Options Considered:**
  1. Override `risk` in `.t3/harness.json` to `codex / gpt-6.3-astra` (`reasoningEffort: high`) **(Chosen)** — keeps cross-vendor three-model checking (`Gemini 4 Neon`, `Claude Fable 5.2`, `GPT-6.3 Astra`) working without touching global `~/.t3/harness/models/default.json`.
  2. Override `risk` to `codex / gpt-6.2-sol` (`reasoningEffort: high`) — slightly older model than `gpt-6.3-astra`.
  3. Edit `~/.t3/harness/models/default.json` globally — avoided modifying shared user harness config outside this repo.
- **Decision:** Chose Option 1 in `.t3/harness.json`.

### Decision 0.2 — Apple Sync Mechanism (`iCloud Drive` Folder Sync vs Direct CloudKit Entitlements)
- **Context:** Making Apple sync easy and reliable for open-source users and local Mac+iPhone builds without forcing Apple Developer Portal CloudKit container provisioning overnight.
- **Options Considered:**
  1. **iCloud Drive folder sync (`~/Library/Mobile Documents/com~apple~CloudDocs/Tabla/`) + Swift bookmark/atomic JSON bridge** **(Chosen)** — zero Apple Developer Portal provisioning steps needed for open-source contributors, automatically syncs across Mac + iPhone via Apple's daemon, integrates directly with the always-on Local Folder JSON sync schema, and can optionally layer E2E encryption on files.
  2. Native CloudKit (`CKDatabase`) private database — requires creating & provisioning a signed iCloud container ID in Apple Developer Portal (`developer.apple.com`), which blocks automated builds and complicates OSS self-building.
- **Decision:** Chose Option 1 (iCloud Drive folder sync alongside Hetzner Server, Local Folder JSON, and Google Drive AppData). Can still add direct CloudKit later cleanly behind the same `SyncBackend` protocol.

### Decision 0.3 — Google Drive AppData OAuth & Morning Credential Paste
- **Context:** Google Drive OAuth clients (`Web` / `Chrome Extension` client IDs + consent screen) have no CLI/API (`gcloud iam oauth-clients` is Workforce Identity Federation only, per `~/.agents/this-mac.md`).
- **Options Considered:**
  1. **Build the full Google Drive `appDataFolder` + optional AES-256-GCM E2E encryption sync provider with mocked tests and a configurable Client ID field in Extension Settings** **(Chosen)** — ships production-ready adapter & documentation cleanly overnight while deploying & end-to-end verifying Hetzner + Local Folder + iCloud Drive live.
  2. Skip Google Drive AppData completely until interactive browser setup — leaves an owner-requested OSS sync option unbuilt.
- **Decision:** Chose Option 1; morning step only requires pasting an OAuth Client ID if you want Google Drive tested live.

### Decision 0.4 — TypeSafe Jev API Key (`JEV_API_KEY`) & Budget Guard
- **Context:** Owner placed `JEV_API_KEY` (~$8.6 balance) in `~/.locker/keys.txt`.
- **Action:** Filed securely via `locker env 1 .env JEV_API_KEY` (chmod 600, gitignored), logged in `~/.agents/key-ledger.md`, and cleared locker. Live Jev integration smoke tests in Phase 2 will be strictly bounded to a tiny payload (<$0.10 total spend) alongside comprehensive offline contract tests.

### Decision 0.5 — Live Comet Browser Inspection (`claude --chrome`)
- **Context:** After a strict zero-new-tab pass (`task-181`), the owner asked to inspect Chrome/Comet and authorized creating one dedicated tab. In `task-213`, `claude --chrome` opened `https://workona.com/0/` and `/0/settings/tabs`.
- **What happened & options considered:** Workona's background extension forcibly claimed each `workona.com/0/*` tab out of the agent's tab group within ~1–2 seconds, dropping browser control. We stopped after two tries per the anti-loop rule (without touching any existing Spaces/tabs), rather than turning off Workona in a live profile or driving OS-level mouse automation while the owner sleeps.
- **Findings captured before reclaim:** Warm shell + full Space list painted in <1s; Settings opens as a centered overlay modal over the sidebar (`Account`, `Chrome` › `Chrome extensions / Tab management / Tab suspension / Mobile apps`, `Apps`, `Spaces`, `Templates`); Tab Management toggles hide behind an `"Open a space to get started"` empty state outside an open Space (two UX traps Tabla explicitly avoids).
- **Morning note:** Up to two orphaned `Workona` tabs (`/0/` and `/0/settings/tabs/`) may sit in the Comet window Workona pulled them into — safe to close by hand. Also installed `chrome-devtools` MCP locally for Phases 1–4 debugging (to be removed at wrap-up).

### Decision 0.6 — Security Boundary for `tabla.pragnyalabs.com`
- **Context:** `*.pragnyalabs.com` already resolves to Hetzner.
- **Decision:** Sync endpoints (`/api/v1/sync/*`, `/api/v1/shares` management) require a strong per-user bearer token (generated randomly on server deploy, stored in `~/apps/tabla/.env` chmod 600; never committed). Public share URLs (`/s/<unguessable-token>`) expose ONLY the explicitly shared Space snapshot (plus optional passcode & expiry TTL), never the user's private library.

### Decision 0.7 — Project Harness Settings (`~/.agents/projects/tabla-tab-manager/settings.json`)
- **Decision:** Pre-set `"verify": false` (CodeRabbit Verify is web-app-only and not onboarded for a Chrome extension/Swift/Rust monorepo; standard CodeRabbit CLI reviews stay enabled on every phase) and `"deploy": "Public at tabla.pragnyalabs.com"` (per owner confirmation A7 so Phase 3 deploys cleanly under `autopilot: true`).

### Stage 0 Research Spend Summary
- `01-workona-web-docs-changelog.md`: ~$0.15 (Exa search/fetch)
- `02-reddit-and-oss-landscape.md`: ~$0.022 (Exa GitHub search)
- `03-workona-videos-keyframes.md`: $0.00 (`yt-dlp` + `ffmpeg` + vision)
- `04-comet-live-workona-audit.md`: $0.00 (local manifest/code & export Python audit)
- **Stage 0 Total Metered Spend:** ~$0.172 (well under the $0.50 cap).

---

## 3. Harness Run 1 — Master Architecture & Design Doc (`35d34f41dcdebf49a2242a18e025615a`)

- **Status:** Completed cleanly (`design-doc` preset; Plan v1 cross-checked by `claude-fable-5-2` + `gpt-6.3-astra`, addressing 34 blocking/major/minor review items).
- **Artifacts:** `plan-v1.md` promoted and updated to [docs/ARCHITECTURE.md](ARCHITECTURE.md) (`v1.1`) and [PRODUCT.md](../PRODUCT.md).
- **API-Price Equivalent Cost (`cost.md`):** **$9.04** (`claude-opus-5-5` explore/clarify `$1.02`, `gemini-4-neon-medium` plan/revisions `$1.63`, `claude-fable-5-2` plancheck `$3.95`, `gpt-6.3-astra` plancheck-b `$2.45`).
- **Overnight Execution Miss:** Run 1 completed in ~18 minutes, but Runs 2–5 did not auto-start overnight because the execution turn omitted the `schedule` wakeup call (lesson permanently recorded in `~/.agents/memory/overnight-workflow-wakeup.md` and `AGENTS.md`).

### Run 1 Autopilot Picks Reviewed & Finalized by Owner (2026-12-18 Morning)
1. **UI Host Default:** Run 1 picked Side Panel → **Owner revised to Pinned Home Tab default** (Workona muscle memory) **+ modular opt-in Chrome Side Panel** sharing `<TablaApp />`.
2. **Space Switch Engine:** Run 1 picked Close & Reopen → **Owner revised to Minimized Hidden Vault Window default** (instant zero-reload switches; backed by IDB-first persistence so closing the Vault in Dock loses zero data + works alongside native `tabs.discard`) **+ modular opt-in Close & Reopen** reusing the explicit-close path.
3. **Ad-Hoc / Untitled Windows:** When switching from an unbound browser window, **open the target Space in a new window AND automatically track/persist/snapshot/sync the current ad-hoc window as an open Untitled Space** (`domain + N` fallback + 1-click Rename / AI name suggestion) so unnamed tabs are never lost.
4. **New Tab Page:** Run 1 picked dual `build:newtab` build → **Owner dropped New Tab page for v1** to focus purely on Tab Management and AI-native features.
5. **AI Availability:** Run 1 picked Mac-only AI → **Owner revised to Hybrid**: Mac Companion ($0 Apple Intelligence `FoundationModels` + local embeddings + `tabla-mcp`) **plus** standalone extension BYO LLM / TypeSafe Jev keys in Settings.
6. **Share Link Privacy (`/s/<token>`):** Run 1 picked server-readable previews → **Owner revised to Zero-Knowledge E2E Share Links** (`/s/<token>#k=<key>`, encrypted client-side with AES-256-GCM; server stores ciphertext only; browser JS decrypts preview from `location.hash`).
7. **Fonts & Density:** Run 1 picked modernized calm density with bundled **IBM Plex Sans + IBM Plex Mono** (SIL OFL) — baseline carried into Phase 1, where **2–3 fresh-eyes visual/UX directions** with rendered screenshots will be presented for owner pick before `build`.
8. **MCP Write Gate:** Preview & single-use confirmation for bulk (>5 tabs) or destructive/restore actions + 7-day forward-op undo journal.
9. **Naming:** Keep `Tabla - Tab Manager` for GitHub & unpacked development (`hgurb/TABLA-Tab-Session-Manager` collision noted in `05-oss-implementation-audit.md`; revisit only before Chrome Web Store publication).

### 5-Repo OSS Source-Code Merit Audit (`docs/research/05-oss-implementation-audit.md`)
- Audited `arsprengel/open-workspaces` (MIT), `hgurb/TABLA-Tab-Session-Manager` (MIT), `TabSlate-dev/TabSlate` (AGPL-3.0, clean-room concepts only), `caijinyc/pin-tabs` (MIT), and `sonnylazuardi/tabla` (unlicensed, skipped).
- Folded **28 clean-room hardening improvements** into `docs/ARCHITECTURE.md` (`v1.1`): split Flow B restart vs extension reload, `meta.deviceId` first-run check, 30 s OS-shutdown burst freeze (Invariant 11), two-sided global 1:1 re-bind + `windows.onCreated`, durable recovery deadlines, `tabs.onReplaced` ID swap, `isRestorableUrl()` blocking `chrome://quit`, strict incognito exclusion, Web Locks (`tabla:win:<id>` + `tabla:commit`), `pushedHlc` CAS outbox + halt-on-reject, non-cascading Space tombstones, forward-op undo, IME `isComposing` guard, and local-only search frecency boost.

---

## 4. Harness Run 2 — Phase 1: Core Chromium MV3 Extension MVP

Run `b1ed1b747c83aaa77820b41ba4023a25`, interactive (`autopilot: false`), builder `claude-fable-5-2`. Build step finished 2026-12-19 on branch `t3/tabla-core-extension`; PR link and merge status are filled in by the later harness steps.

**Owner decisions applied in the build**

- Plan v2 approved. Mockup pick: "Familiar (Workona, modernised)", search trigger as a header pill, all seven flagged departures from Workona approved.
- Build notes: the header search pill hints both `Alt+S` and `Ctrl/Cmd+K`; the All / Work / Knowledge control has extra right padding; Workona Slate dark is the default with all six themes built in.
- Tab Suspender and per-tab Saved Resources are not built (dropped in plan v2).

**Choices the builder made (reversible; listed for review)**

- UI styling uses the approved mockups' own CSS and inline icons instead of Tailwind, shadcn/Base UI, sonner and lucide-react: the design was already drawn in plain CSS tokens, and this added no dependency.
- The tab-loss guard steps in when one save would drop either 30% of loaded tabs or more than 20 loaded tabs (the earlier 5-tab minimum was removed in review round 2).
- Window-scoped pinned tabs stay in the window on a switch and remain saved only in the Space they were pinned in.
- "Exact address" duplicates ignore in-page `#fragments` (the strict URL key drops them), so the synthetic fixture reports 2 exact duplicates, not the 1 written in research note 04 B4.
- A browser start that arrives without `onStartup` (every known window id is gone) is treated as a restart.

**Measured (Playwright Chromium, Apple Silicon Mac, 608 Spaces / 6,729 tabs; 7,351 links with legacy resources)**

| What | Result | Target |
|---|---|---|
| Workona import, in the extension | 0.39 s | under 1.5 s |
| Workona import of all 7,351 links, unit test | 0.18 s | under 1.5 s |
| Search: overlay open to first result | 56 ms | under 300 ms |
| Search: warm query to rendered results, p95 | 7.3 ms | under 10 ms |
| Sidebar scroll | 60 fps, 31 rows in the DOM | 60 fps |
| Switch between two 40-tab Spaces, Vault mode | 0.88 s there, 0.70 s back (0.4 s is the settle wait) | no target set |
| Switch between two 40-tab Spaces, Close mode | 0.91 s there, 1.07 s back | no target set |

Cost of paid services: $0.00.

---

## 5. Harness Run 3 — Phase 2: Native Swift macOS Companion + Apple Intelligence + Semantic Search + Jev + MCP

Run `5fb1e138b9a7875a53b232de1cc440ff`, build step on branch `t3/native-companion-ai-search-1` (2026-12-19). The PR link, merge status and review rounds are added by the later harness steps.

### Options the harness picked while the owner was away

| Screen | Picked | Why |
|---|---|---|
| Reorganize / move suggestions preview | Modal, moves grouped by destination Space | One checkbox per move and one per destination; fits 390 px as a full-screen sheet. The drawer variant was not built. |
| Settings → AI & Integrations | Three stacked sections (Mac app, Kosha, your own AI keys) | Every status is visible without opening anything. The connections-list variant was not built. |

### Decisions made during the build

1. **A sixth Swift target, `TablaRuntime`.** The plan named five targets. The socket server, profiles, folder sync, backups and the approval gate live in a library of their own so tests drive them without starting the menu bar app. `TablaCompanion` is the window and the CLI modes around it.
2. **`tabla-bridge` is a relay only.** Chunking and SHA-256 verification are end to end between the extension and the Mac app; the bridge copies frames, announces `bridge.status` when its socket comes up or goes down, and never exits on a large frame (a single frame over 32 MiB is refused with an error frame). The Unix socket uses the same 4-byte length framing as Chrome.
3. **No frame over 256 KiB.** `BRIDGE_CHUNK_BYTES` is the frame limit; each `chunk.data` carries base64 of at most 189,000 raw bytes, so the encoded frame stays under it.
4. **`LanguageModelError` does not exist on macOS 26.** It is macOS 27+. On this Mac (26.7.4) the on-device model throws `LanguageModelSession.GenerationError`; both are mapped to the same four outcomes. `tokenCount(for:)` is 26.4+; before that the prompt is sized at three characters a token.
5. **The MCP SDK's 1.0.0 API is `addTool` / `waitUntilFinished`,** not the `withMethodHandler` form the plan quoted. Checked against the resolved package.
6. **No test-only approval hook is compiled at all.** Tests answer proposals through the same in-process call the approval window makes. The packaging script fails if a shipped binary contains `confirmToken` or an auto-approve string.
7. **The Anthropic call in the extension is a plain `fetch`, not the SDK.** It goes through the service worker's injected `fetch` (so it is permission-gated and testable) and adds no dependency. No structured-output schema is sent: the reply is asked for as JSON and parsed defensively.
8. **`pushedHlcByBackend` CAS was not built.** Edits go to the Mac app as debounced deltas from an in-memory outbox; every (re)connection sends the whole library, so a dropped delta is repaired by the next snapshot. Simpler, and nothing reads the per-backend clock yet.
9. **Kosha archive only for a person's own action in Tabla.** A tab closed in the browser's tab strip is saved by autosave (the engine), so it does not archive in Kosha; closing or moving it in Tabla does. MCP-applied changes do not archive either. This is the rule as written in §0.11.
10. **A shouted name is put in sentence case.** The on-device model answered `BAKING AND TRAVEL`; Tabla shows `Baking and travel` (normal writing everywhere).
11. **The Kosha backend change was not made in this step.** The step's brief lists `kosha-knowledge-library` as read-only and says everything outside the worktree stays as it is. The extension's 422 probe ("This Kosha server does not accept Tabla yet") is what a real Kosha answers until `source: "tabla"` is added there.
12. **Nothing was installed on this Mac.** `packaging/package_app.sh` was run into a scratch folder with an ad hoc signature and `--no-manifests`. The Developer ID signing run, the copy to `/Applications` and the browser host manifests are the owner's step (each `codesign` call can raise a Keychain prompt).

### Changed in review round 1

1. **An undo through MCP is judged like any other change.** `tabla_undo_batch` first asks the browser what the undo would do (`describe_undo`: tabs touched, and whether anything would be removed or archived). Over 5 tabs, or destructive, it needs approval in the Mac app and is then called again with the `proposalId`. An answer the Mac app cannot read counts as needing approval.
2. **A Kosha token belongs to the server it was saved for.** It is stored with that server's origin and is not sent anywhere else; changing the Kosha address asks for the token again.
3. **`koshaLastSyncedAt` and `spaceKindProvider` are local only.** A Kosha send no longer moves the library's revision or reaches other devices, so it cannot make a waiting MCP approval stale.
4. **Pages opened in the browser reach Kosha too.** Autosaved changes in a mirrored Space are sent (batched over 5 s). Archiving in Kosha is still only for what the person removes in Tabla (decision 9 above).
5. **"Sync automatically" off means nothing is sent by itself**, including retries and catch-up. Turning it on, or connecting Kosha, enrolls the Knowledge Spaces that exist already.
6. **Tabla does not classify Spaces on its own while a change waits for approval** in the Mac app; a classification the person asks for still runs.
7. **Folder sync uses FSEvents on the sync folder**, keeps changes the folder refused until a write succeeds (across restarts), and runs one pull at a time per profile.
8. **Packaging signs with any code-signing certificate before falling back to ad hoc** (hardened runtime only with Developer ID), and stops only a copy running from the bundle it replaces.
9. **Still not done: the Kosha backend change** (decision 11 above), for the same reason.

### Changed in review round 2

1. **Kosha is told about a removed tab as it was in the Knowledge Space.** The page's address and title are kept from the moment it left; where the tab went and what it shows afterwards is never read for an archive. An undo also withdraws an archive that was waiting for a retry.
2. **The Mac app classifies the tabs the extension sends** (`ai.classifySpace` carries `title` and `tabs`), not its own copy of the Space, which can be an edit behind.
3. **An AI verdict yields to a newer choice.** It is applied only if the Space's type has not been set since the question was asked, and an unasked verdict is dropped if a reorganize preview opened or automatic classification was switched off meanwhile.
4. **The library revision moves on every accepted change from another device,** including one older than this browser's newest clock, and the Mac app adopts the revision the browser reports after a merge. A refused or failed commit puts the clock back.
5. **An approved undo checks its revision under the commit lock,** as other approved changes do.
6. **A page resting in the Vault for a tab another device re-addressed is let go of** and moved into a window of its own; the saved tab keeps the new address.
7. **A key kept only by the Mac app is shown as "Saved in the Mac app"** with the model the Mac app uses (`ANTHROPIC_DEFAULT_MODEL`); the model picker is disabled and there is no Remove button in the browser for it.
8. **Turning folder sync back on writes what changed since this device's last snapshot in that folder into its change log,** because other devices read a snapshot only once.
9. **Deltas wait while a whole-library send is in progress,** and a refused first send is retried on the same connection.
10. **Still not done: the Kosha backend change** (decision 11 above). It needs the owner's go-ahead to change `kosha-knowledge-library`, which this run may only read.

### Changed in review round 3

1. **A page resting out of sight whose tab another device re-addressed, removed or moved is moved into a window of its own,** whether it rested in the Vault, a parked group or as a kept pin. It stays listed until it is out, so the window it sat in never saves it as its own, and it is never closed. (Round 2 dropped the listing first and relied on the Vault sweep, which does not look at parked tabs.)
2. **A remote change of address counts even when only the fragment differs,** and the tab stays out of page matching until it is loaded from its saved address.
3. **Share-link keys are cut where a bridge message becomes bytes** (`BridgeClient.send`), so snapshots, deltas, AI requests and answers are all covered by one rule.
4. **A change approved in the Mac app is refused if saving the window first changed the library** (a page went elsewhere after the approval). The person's own preview in Tabla keeps the earlier, lenient rule: they are looking at the live window.
5. **A verdict is tied to exactly what the model was shown** (Space name, each tab's id, title and whole address), not to the coarse fingerprint used to decide when to look again.
6. **A whole-Space archive carries the name and colour Kosha knew**, also on retries after the Space was renamed as a Work Space. An archive of tabs that is on its way when the close is undone is not retried.
7. **`tabla_propose_organization` runs only with Apple Intelligence.** Without it the tool is refused; it never falls back to a Keychain key.
8. **Field merge walks the field clocks too** (TypeScript and Swift), so the clock of a removal survives when the field is absent on both sides. Three shared vectors were added to `golden-hlc.json`.
9. **Changes from the sync folder reach the browser in 4 MiB batches, each entity once;** a batch the browser took is not sent again.
10. **"Back up now" first delivers pending edits to the Mac app;** whole-library sends run one at a time; the Mac app's abilities are asked again during searches and when Settings opens.
11. **Still not done: the Kosha backend change** (decision 11 above), for the same reason.

### After the reviews: the Kosha backend and backups

1. **The Kosha backend change now exists, on a local branch only.** Branch `tabla-capture-source` (commit `9b15698`) of `kosha-knowledge-library`, in its own checkout at `~/.t3/worktrees/kosha-knowledge-library/tabla-capture-source`; the main checkout was not touched, nothing was pushed or deployed. It accepts `source: "tabla"`, adds `kosha/parsers/tabla.py`, archives through `archived_at` with `raw.tabla.tabla_archived`, and never un-archives what the person archived in Kosha. `uv run pytest`: 280 passed (271 before, 9 new). This replaces decisions 11 and "still not done" above.
2. **The real end-to-end check was run:** the extension's own `KoshaMirror` posted to that Kosha app running locally on its test database, and the items were read back through Kosha's API (mirror, archive of a closed tab, archive of the whole Space, re-mirror, a manual archive kept). It is `tests/unit/kosha-live.test.ts`, skipped unless `KOSHA_LIVE_URL` and `KOSHA_LIVE_TOKEN` are set.
3. **Kosha's tests expect Postgres on port 5544, which did not exist on this Mac.** A container `kosha-test-pg` (`pgvector/pgvector:pg17`, bound to 127.0.0.1, holding only `kosha_test`) was created for them and left stopped; OrbStack was started for it and stopped again.
4. **Every text in a backup is cleaned of share-link keys** (`BackupManager.payload`), so a key typed into a Space or group name reaches neither the Downloads backup nor the copy sent to the Mac app.

### Live results (this Mac, macOS 26.7.4, Apple Intelligence available)

- `TablaCompanion --smoke-ai`: name a 60-tab Space 3.3 s; classify 0.8–1.0 s; reorganize 60 tabs into 3 existing Spaces 23–26 s (20/20/20, matching the synthetic split); hybrid search for "distributed clock ordering" returned the clock papers first. Cost $0.00.
- `--live-jev`: one classification and one three-tab move request against `jev-latest`, all three tabs placed correctly. At most $0.004 by the code's stated ceiling (the API's own charge was not read back), under the $0.10 cap.
- Other paid services: $0.00.

---

## 6. Harness Run 4 — Phase 3: Rust Sync & Share Server (`tabla.pragnyalabs.com`) + Multi-Backend Cloud Sync

Run `d42538b1d2807f816749cf5f3f194bdb`, branch `t3/phase-3-sync-share-server-1`. This section is written by the build step. The PR, the deploy to `tabla.pragnyalabs.com`, the live measurements (latency, memory, the checks through nginx and Cloudflare) and the reset of the test database belong to later steps of the run and are added below when they have happened.

### Options the harness picked while the owner was away

- `tabla.pragnyalabs.com` is public for sync and share links; share links expire after 30 days by default; one Space per share; the sync token is delivered as a private file on this Mac (`~/.config/tabla/sync-token.txt`).
- Sharing is reached from the Space `⋮` menu only; active links are listed and revoked in Settings, Sync & Sharing. Active share rows intentionally offer **Revoke** only (no Copy action), reconciling R7 with the approved stacked mockup, because zero-knowledge share keys (`#k=...`) are shown once at creation and intentionally never stored anywhere.
- Settings, Sync & Sharing uses stacked sections (one per destination), and the public share page uses the "Space page" layout. The other two drawn options (a destinations list, and a summary beside the tab list) were removed from the code.

### Decisions made during the build

- **The server never merges.** A payload may be ciphertext, so the server only refuses to overwrite: an item whose stored copy has a newer clock, or was changed by another device after the cursor the pushing device names (`baseServerCursor`), comes back as a conflict with the stored copy. The device merges and pushes again.
- **The outbox is the library.** Each entity carries, per destination, the clock it had when that destination last took it. An acknowledgement is written only if the entity's clock and its field clocks are still what was sent, because a merge can change a field and leave the entity's own clock as it was.
- **A cycle pulls once more after it pushed.** The server's cursor then covers the device's own writes, which is how a server that was reset is noticed (its cursor is lower than the one seen) and filled again. An empty or reset server never deletes local data.
- **The recovery key is the key.** The 256-bit key derived from the passphrase (PBKDF2-SHA256, 600,000 rounds, one salt per library) is shown once as `TBLA-` and 13 groups of base32, then stored as a non-extractable `CryptoKey`. A second device unlocks with the passphrase (the salt travels in every envelope) or with the recovery key.
- **Switching encryption re-sends everything.** Items that come back from the server in the old form are merged but not counted as "the server holds this", so each is sent again in the new form. Turning encryption off keeps the key on the device, so data another device still encrypts stays readable.
- **A decryption failure locks sync.** Nothing of that page is merged and the cursor does not move. This covers a missing key, a wrong key and a tampered item (type, id, clock and state are authenticated).
- **The share page is one static file for every token.** The server renders nothing of a share, so its Open Graph tags are generic. The page's script and stylesheet are served from the same origin under `default-src 'self'` with no inline code; tab icons are coloured letters, so the page asks no other site for anything.
- **Every passcode try counts**, right or wrong, per (address, share), before the share is looked up. The address is `X-Real-IP`, or the socket's peer when the header is absent.
- **A revoked or expired share loses its ciphertext**; the row stays so the page can say which of the two happened.
- **Request logs name the route pattern** (`/s/{token}`), never the address asked for, so a share token is not written to a log.
- **The share-page content script may ask for one thing.** The service worker now checks the sender of every message: Tabla's own pages may ask anything; any other sender may only ask to import a share, and only from an `/s/` page of the built-in server or the one configured in this profile.
- **A new share host triggers one clean-up.** When a self-hosted server is first saved, links to it that were stored earlier lose their keys in the library, snapshots, undo records, the Kosha queue and log, and the newest backup file is rewritten. Daily backup files from earlier days cannot be rewritten and age out after 14 days.
- **Google Drive uses `launchWebAuthFlow`** with the person's own client ID and the `drive.appdata` scope, in the same per-device file layout as the Mac folder sync. A 401 is renewed silently once before the person is asked to sign in again.
- **The sidebar footer shows the sync cue in place of the backup line** once a destination is set up. The backup line returns there when a backup needs attention, and is always in the profile menu.
- **`rand 0.10`, `argon2 0.6`, `sqlx 0.9`, `axum 0.8`** as planned; `tower-http` was not needed (headers and the request log are 20 lines of middleware).

### Changed in review round 1

- **A destination that changes starts clean.** Another server, another token on it, or a Drive disconnect drops the "held there" marks, the quarantine and any lock that destination caused, so everything is owed to the new one and a lock never outlives the server that caused it.
- **A merge checks its session under the commit lock** and writes the cursor in the same transaction, so a server disconnected while a merge waited merges nothing.
- **A push without a cursor has seen nothing** (the server treats it as cursor 0), so it cannot overwrite another device's row.
- **A device rewrites other devices' items only during its own encryption switch.** Two devices that disagree no longer rewrite each other for ever. Turning encryption off is still per device: a device left on keeps sending ciphertext, which the others can read. A library-wide setting would need a new synced record and was not added.
- **A switch is not finished while an item is set aside**, and this device's Drive files are rewritten (snapshot in the new form, empty ops file) so no readable line stays under the encrypted ones. Other devices' Drive files change when those devices switch.
- **Share links are bound to the server that issued them**; hosts of servers used earlier keep losing their link keys; a disconnected self-hosted server is no longer trusted and its page script is unregistered.
- **Importing from a share page needs a real click** on the page's import button (`isTrusted`), one import per click.
- **A rejected token or a lost Google sign-in is not retried** by edits or the alarm until the person acts; a wait the server asked for survives an edit.
- **A restored backup** whose merge leaves an entity's clock unchanged is owed to every destination again and reaches the Mac app.

### Changed in review round 2

- **Round 1 assumed a device may accept the other encryption form as synced once its own switch is over. That was wrong for a device with encryption on.** Now a device that says "on" always re-encrypts readable items it merges, whoever wrote them. A device that is off rewrites encrypted items only during its own switch, so two devices that disagree settle on the encrypted form, and the one that is off says "another device still has encryption on". Turning encryption off for the whole library still means turning it off on each device; a library-wide setting would need a new synced record.
- **Unlocking a device starts the same migration as switching on**: what it had synced in readable form is owed again, and its own Drive files are rewritten.
- **The key, the mode and the migration record are saved in one transaction**, with a small key check. A key offered later must open the item that locked sync or that check; with neither, no key is taken.
- **A lock ends every cycle in flight**, on every destination.
- **Each destination's cursor is updated inside the commit**, so a server pull and a Drive pull at the same moment cannot overwrite each other's cursor.
- **A push answer must account for every item** (`accepted` plus the refusals named), or nothing is marked as sent. A batch refused as too large is retried with half as many items, down to one.
- **The saved share hosts are loaded before the first backup and the first snapshot to the Mac app.**
- **Another Google client ID is another destination**, with or without a disconnect in between.
- **Settings shows a stuck switch**: the error, the direction (encrypting or back to readable), a progress count that includes items set aside, and Drive's own "Retry blocked items".
- **The share page is redrawn only when something happened**, so the keyboard focus stays on the download button.

### Changed in review round 3

- **Round 2 let a device with encryption off keep sending while another device still encrypted, on the assumption that the other device would encrypt it again soon enough. That device can be offline for days.** Now a device that is off and sees encrypted items from another device pauses its own sending and says why; it still receives. The pause ends when it turns encryption back on, or when the other device turns it off (its items then arrive readable).
- **A lock belongs to the destination that raised it** and is lifted only by unlocking or when that destination goes. The lock and the item a key is proved against are saved in one transaction.
- **Unlocking with another key than the one the device used re-sends everything under the new key.**
- **A device's Drive files are rewritten whenever they may be out of step** with the form it sends now (after a switch, a key change, or any new sign-in), not only during a switch that Drive was connected for.
- **Signing in to Drive always starts clean**: which Google account answered cannot be told with the app-folder scope alone, so no marks or cursors are carried over.
- **The server names its database** (`storeId`, made once with it). A server that was reset and filled again by another device is noticed even when its sequence is back at the number the device last saw.
- **Every text in a sync item is redacted, at any depth**, including fields this build does not know. A name or note typed into a Space is stored without a share key in the first place.
- **A push answer that names an item that was not sent, or one twice, is not acted on at all.** An item set aside is retired when a newer version of it goes through.
- **Disconnecting the last destination ends a switch that was waiting on it**, and progress counts every destination.

### Verified in this build step (this Mac)

- `pnpm -r typecheck` clean; `pnpm -r test` 62 schema + 441 extension; `cargo test` 24; `swift test` 114.
- `pnpm test:e2e` including three tests that run the built extension against the built server on `localhost` with a throwaway database: two browser profiles syncing, encryption switched on from Settings (the server's rows checked with `sqlite3` for plaintext), a share created from the Space menu, opened at 390 and 1440 px in Dark and Light, imported with one click, a forged-origin import refused, the link revoked, the passcode page and its limit, and the `.tabla-share.json` fallback in a browser without Tabla.
- 9 server rules and 20 extension rules were each broken on purpose and the tests failed as expected (two gaps found this way were closed with new tests).
- Cost: $0.00.

### Not done in this build step

- Google Drive against Google (waits on the owner's OAuth client ID, Decision 0.3).

### PR #3 Merge & Live Deployment (`https://tabla.pragnyalabs.com`)

- **PR #3 merged:** Squash-merged to `main` as `8b84e3d` (`https://github.com/sreenivasanac/tabla-tab-manager/pull/3`).
- **CodeRabbit remediation:** Resolved all 15 review findings (`1835aae`), 4 delta findings (`a1a807c`), and 3 GitHub inline findings (`373006e`), including Drive write blocking during peer-encryption pause/lock/epoch changes, per-IP open-key cap in `RateLimiter`, `PUBLIC_BASE_URL` host validation, `clockPrint`-aware quarantine identity, isolated `driveConfigEpoch`, atomic `peerEncrypted` commit in `decryptAll`, non-clobbering `redactionSweep` and token draft clearing, `share.js` passcode/selection preservation across theme updates, Swift envelope validation, and all 5 390 px keyboard focus transitions. Local delta `cr-review --deep --agent --base-commit a1a807c` returned **0 findings**, and GitHub `CodeRabbit` passed (`3m58s`) with zero new comments.
- **Final pre-merge verification:** `pnpm -r typecheck` clean; `62` schema tests, `454` extension tests (`1` opt-in live Kosha skip), `27` Rust tests, `114` Swift tests; `25/25` Playwright E2E (`295 ms` import, `3.4 ms` warm search p95, `61 fps` scroll) + `3/3` `phase3-sync.spec.ts` re-run after final delta; 390 px keyboard driver verified all 5 previously failing focus transitions (`Open in AI & Integrations`, `Revoke`, `Encrypt before syncing`, `Turn on encryption`, `Unlock`). The only driver `FAIL` line was the intentional Revoke-only active share row (see above).
- **Linux cross-compile & deploy:** OrbStack Docker Hub pulls stalled behind `proxy.orb.internal:8305`; installed `cargo-zigbuild` and cross-compiled `x86_64-unknown-linux-gnu.2.36` natively on macOS (`21.2 s`, stripped `3.7 MB` ELF binary linking only `libm`, `libc`, `ld-linux`). Deployed to `/home/agent/apps/tabla/` (`tabla.service`, `127.0.0.1:8070`, SHA-256 token hash only in `chmod 600` `.env`; raw token generated locally in `~/.config/tabla/sync-token.txt` `chmod 600`, never printed or copied to server). Provisioned Let's Encrypt TLS via `sudo new-site tabla 8070` (expires 2027-03-20), set nginx `client_max_body_size 6m;` (no Umami).
- **Live acceptance checks (`https://tabla.pragnyalabs.com`):**
  - `GET /healthz` → `200` `{"ok":true,"schemaVersion":1}`; unauthenticated & wrong-bearer pulls → `401`.
  - Authenticated push/pull round-trip with synthetic tab → `200`, exact item returned.
  - Body limits through Cloudflare + nginx: `5,000,187`-byte share → `201`; `6,400,189`-byte share → `413`.
  - Zero-plaintext SQLite check (`python3` `sqlite3` on `/home/agent/apps/tabla/data/tabla.db`): 0 occurrences of synthetic title, URL, `#k=` key, or passcode.
  - Rate limit & proxy header isolation: Mac 5 wrong unlocks → `403`, 6th → `429` (`Retry-After: 599`), spoofed `X-Real-IP: 198.51.100.77` → still `429`, Hetzner second IP → `403` (independent bucket).
  - Live Chromium Playwright with unmodified production extension (`apps/extension/.output/chrome-mv3`): decrypted preview at `1440×900` and `390×844` (no horizontal overflow), zero `#k=` leaks across 4 requests, zero third-party requests, clean console, real 1-click **Import into Tabla** created exact Space & 2 URLs, revoked link API → `404` and reload shows `"This link no longer works"`.
- **Live metrics:** 20 sequential authenticated pulls across Cloudflare → **`210.3 ms` p50, `345.6 ms` p95**; server RSS RAM → **`30,188 KiB` (`29.48 MiB`)** after 5 MiB upload + Argon2id.
- **Database reset:** Stopped `tabla.service`, removed `tabla.db*`, restarted (`active`); live `GET /api/v1/sync/pull` returned `isEmptyStore: true, items: []`, `GET /api/v1/shares` returned `shares: []`.
- **Still not tested live:** Google Drive OAuth (awaits owner's OAuth Client ID, Decision 0.3), iCloud propagation, live Kosha backend (`tabla-capture-source` branch not deployed), real Comet/Brave profile install, paid Jev/Claude calls in Phase 3.

---

## 7. Harness Run 5 — Phase 4: SwiftUI iPhone Companion App

Run `4d42f9f3b0462a57a4c806b28271a2ce`, 20 December 2026. Local build only. PR, merge and distribution are separate workflow steps. No paid API calls were needed for the build.

### Autopilot choices

- The harness picked native inset lists for Spaces. Spaces, Search and Settings use SwiftUI navigation. The six Tabla themes start in Dark Workona Slate. The phone supports browsing, saving and light edits. Desktop keeps the bulk tools.
- Choose a Space on each save. The extension reads a local Space index, writes an atomic record in the App Group and checks the file before dismissing. The app reuses its ID for the tab, so replay preserves later edits even after the last 500 receipts expire.
- Paste the server token in Settings. The app keeps credentials in Keychain. Unlock existing encrypted libraries on the phone with the passphrase or recovery key. Change encryption settings on desktop.
- Share a Tabla link to the extension to preview it on the next app launch. The app consumes a protected handoff file so the key stays out of custom URL schemes and ordinary saved tabs. iCloud Drive is optional. The folder picker grants access through a security-scoped bookmark.
- Target iOS 26 and verify in Simulator first. Before testing on hardware, register `com.pragnyalabs.tabla.ios` and `com.pragnyalabs.tabla.ios.share` with the signing team and enable `group.com.pragnyalabs.tabla` for both. Review encryption export compliance before TestFlight.

### Evidence and limits

Xcode built the app, Share Extension and UI tests with ad hoc Simulator signing. Both binaries contained the App Group entitlement. On an iPhone Simulator running iOS 27.2, Safari saved a page while Tabla was terminated and the local Rust server was stopped. After relaunch the selected Space contained the page offline. With the same server database back online, an independent Swift library pulled twice and found one matching tab with the expected parent and both URL keys. This used a new client identity on the Mac as the peer. The Simulator also passed delete and Undo.

[Light](screenshots/ios/spaces-light.png) · [Dark](screenshots/ios/spaces-dark.png) · [Share picker](screenshots/ios/share-picker.png) · [Offline](screenshots/ios/offline.png)

- 62 shared Swift tests passed with the three server checks enabled, plus 67 Mac tests. The encrypted server database dump contained none of the three test plaintext markers. The Mac packaging smoke test passed.
- 63 schema and 455 extension tests passed. One live Kosha test skipped. Type checking, the extension build, 27 Rust tests and three Chromium sync and sharing tests passed.
- The extra Knip scan reported 22 existing unused exports. They remain in place. The generated extension encryption sequences and Knip configuration came from project memory.
- No physical phone, second physical device, iOS 26 runtime, production account, real iCloud Drive propagation or device provisioning was tested. Folder tests used local directories. The full Chromium suite was outside this run.

### Review round 1, 21 December 2026

The iPhone now sets damaged intake records aside and leaves temporarily protected files in place for the next drain. A failed intake pass no longer prevents server sync. Server encryption stays separate from Mac folder sync. The Mac reader accepts plain records, so choose a private folder using **Choose unencrypted folder** to allow readable copies. Existing encrypted folder files stop the write with an explanation. A missing cloud download no longer holds up available peers.

Across the staged runs, 80 shared Swift tests passed, including the three local server checks. The Mac suites passed 67 tests, Rust passed 27, and TypeScript passed 64 schema and 455 extension tests with the live Kosha test skipped. The iOS 27.3 Simulator connected to a local Rust server and waited for Safari to display the health response. With the server stopped and Tabla terminated, the extension saved the page. The independent Swift client found exactly one copy after reconnect and two pulls.

The preview test used a separately staged handoff file and a desktop-only tab. After launch the handoff was gone and neither the library nor the Space index contained a share key. The phone can display the title for links it creates locally. Links created elsewhere have only the public metadata available from the server.

[Desktop-only tab](screenshots/ios/desktop-light.png) · [Undo](screenshots/ios/undo-dark.png) · [Create a link](screenshots/ios/create-light.png) · [Preview](screenshots/ios/preview-light.png)

Physical devices, live iCloud Drive, the production account and iOS 26 remain unverified. The rate-limit checks used HTTP response fixtures.

### Review rounds 2 and 3, 21 December 2026

- When another device turns encryption off, the iPhone stops sending and asks for confirmation. The server sees record types and IDs in clear and could forge plaintext rows, so the phone never switches on the server's word alone. **Keep encryption on** re-sends the library encrypted.
- An encrypted library stays tied to the server it was decrypted from. **Remove library from this iPhone** in Settings is the way out when that server is gone; edits not yet synced are lost. The library key is stored per library, so disconnecting the server keeps folder sync unlocked.
- Unsaved desktop windows are no longer Spaces on the phone or in the Share Extension. Space Groups follow desktop order, and Spaces in a deleted group appear ungrouped.
- Folder sync reads, hashes and writes off the main actor and skips unchanged peer files. At 608 Spaces and 6,729 tabs on this Mac (release build), an idle folder pass went from 0.58 s to 0.003 s. The main actor still blocks about 0.09 s for each commit that rewrites the library file. Not measured on an iPhone.
- URL keys now match the browser for `|`, `[`, `]`, `{`, `}`, `^`, backslash and long-form IPv6.
- Tests: 100 shared Swift (5 opt-in: four local server checks and one timing check), 67 Mac, 27 Rust, 63 schema and 455 extension. The three server-backed Swift checks passed against local Rust servers.

### iPhone test round 1

The app and Share Extension target iPhone only. The icon uses the browser extension’s T. Search has a dedicated tab with an always-visible search field. The extension reads Appearance and Theme from the App Group. Dismissing the damaged-save notice keeps the quarantined records and lets new failures raise a fresh notice.

The iPhone 17 Simulator on iOS 27.3 passed three cold launches with Search visible on the first tap. The installed app reported device family 1 and a primary icon. A Safari save with Tabla terminated and the local Rust server stopped appeared in the selected Space on launch. After reconnect, a second Swift client found one copy across two pulls.

The checks covered 101 shared Swift tests across staged runs, 67 Mac tests, 27 Rust tests, 63 schema tests and 455 extension tests. The live Kosha test was skipped. This round used a local server and Simulator. Physical hardware, iOS 26, production sync and real iCloud transfers remain unverified.

### Final check, 21 December 2026

- **Remove library from this iPhone** now also disconnects the iCloud folder: it clears the folder bookmark and the plaintext-folder consent and deletes the server token. The store refuses folder sync until a folder is picked again. Before this, the next refresh read the removed records back from the folder's readable files. A new Swift test reproduced that (it failed before the fix) and passes now.
- Settings shows "Saved in Keychain" only for the server address whose token is in the Keychain. Dismissing the damaged-save notice works before any failed save exists. "Pick another Space" stays left-aligned at the largest text size, and taps anywhere in its row open the menu.
- The app icon PNG was already committed in 017a002. CodeRabbit's PNG path filter hid it from the review.
- Folder sync still merges readable rows before checking the plaintext-folder consent. The app saves that consent with every folder pick, so the order only matters for a direct call to the store.
- Tests: 104 shared Swift tests passed with 5 opt-in tests skipped. The three local-server checks and the full-size timing check then passed one at a time. 67 Mac, 27 Rust, 63 schema and 455 extension tests also passed (one live Kosha test skipped), and type checking was clean. A second extension run, made while the Simulator suite loaded the Mac, failed five timing and snapshot tests; all five passed when rerun on their own. The Simulator build of the app and Share Extension had no warnings. `test-offline.sh` passed all nine stages twice on a new iPhone 17 Simulator on iOS 27.3, the second time on the final code: Connect, SafariReady, OfflineShare, Reconnect, Undo, Light, ShareDelivery, PreviewAndDesktop and LockedAndFailed. In that run Safari saved a page while Tabla was terminated and the server was stopped. After relaunch the link was in the chosen Space, and after reconnect a second Swift client found exactly one copy.
- Rechecked by hand in the Simulator with a seeded desktop library: archived and temporary Spaces were missing from the Share Extension picker, Move to, Pick another Space and Search's default scope. They appeared only under Search's Archived scope. The Space detail header wraps at the largest text size, and the Theme label follows the accent after switching Light and Dark.
- Still unverified: a physical iPhone, iOS 26, sync with the production server, real iCloud Drive propagation between a Mac and an iPhone, and the Remove-library button itself on a phone with an encrypted library and a connected folder (the store test covers the logic).

---

## 8. Morning Checklist & What Was Not Tested

*(Will be finalized upon completion of Runs 1–5.)*
