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
- **Context:** `claude --chrome --permission-mode auto` connected to the browser extension bridge (`"Browser 1"`), which requires creating a new tab group/window (`createIfEmpty: true`) and cannot inspect pre-existing tabs or Workona's sidebar/popup.
- **Options Considered:**
  1. **Stop without creating windows/tabs to guarantee zero impact on the owner's live Workona session while asleep**, relying instead on Workona v3.1.35's local `manifest.json`/`background.js` audit + 18 UI videos & keyframes (`03`) + 608-Space real export schema (`04`) **(Chosen)**.
  2. Open a new window/tab to `workona.com/0/` — rejected because Workona's extension tracks new windows and could create an unsaved Space or mutate live Workona sync state.
- **Decision:** Chose Option 1. A 6-step read-only checklist remains in `docs/research/04-comet-live-workona-audit.md` if you want to compare live Comet timing in the morning.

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

## 3. Harness Run 1 — Master Architecture & Design Doc (`design-doc`)

*(Pending execution — will populate with Run ID, `decidedForYou` options/rationales, plan path, `docs/ARCHITECTURE.md`, and API-price cost.)*

---

## 4. Harness Run 2 — Phase 1: Core Chromium MV3 Extension MVP

*(Pending execution — will populate with Run ID, PR link, merge status, `decidedForYou` options/rationales, real 608-space/6,729-tab import & search latency benchmark, and API-price cost.)*

---

## 5. Harness Run 3 — Phase 2: Native Swift macOS Companion + Apple Intelligence + Semantic Search + Jev + MCP

*(Pending execution — will populate with Run ID, PR link, merge status, `decidedForYou` options/rationales, live `FoundationModels` + Jev + MCP test results, and API-price cost.)*

---

## 6. Harness Run 4 — Phase 3: Rust Sync & Share Server (`tabla.pragnyalabs.com`) + Multi-Backend Cloud Sync

*(Pending execution — will populate with Run ID, PR link, merge/deploy status, `decidedForYou` options/rationales, live `tabla.pragnyalabs.com` latency/RAM/Playwright verification, and API-price cost.)*

---

## 7. Harness Run 5 — Phase 4: SwiftUI iPhone Companion App

*(Pending execution — will populate with Run ID, PR link, merge status, `decidedForYou` options/rationales, iOS Simulator build/test/screenshot verification, and API-price cost.)*

---

## 8. Morning Checklist & What Was Not Tested

*(Will be finalized upon completion of Runs 1–5.)*
