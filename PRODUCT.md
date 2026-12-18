# PRODUCT.md — Tabla - Tab Manager

## Vision
**Tabla - Tab Manager** is a free, open-source (MIT), self-hostable, AI-native browser workspace and tab manager inspired by Workona — built to be dramatically faster, indestructible, distraction-free, and genuinely respectful of user data.

## Target User & Scale Benchmark
- Single-user knowledge workers, developers, and researchers managing deep multi-project contexts in **latest Chromium browsers** (Comet, Chrome, Brave, Edge — Chromium 130+).
- Designed and tested from day one for real power-user scale: **600+ Spaces (active + archived), 20+ Space Groups, and 7,000+ tabs & saved links** with sub-frame UI smoothness and `<10 ms` search.

## Core Jobs to Be Done
1. **Work in isolated Spaces without mental clutter:** One Space per browser window; switch Spaces effortlessly using Workona's familiar **Pinned Home Tab** (`default`) or optional **Chrome Side Panel**, with instant **Minimized Vault Window** switching (`default`) or optional **Close & Reopen** switching (`opt-in`).
2. **Never lose a tab or Untitled window:** On first install, Tabla takes a read-only snapshot and offers 1-click **Offer to adopt** per existing window (undoable for 7 days). Day-to-day, every new plain browser window (`⌘N`) with real tabs is **immediately tracked** as an open **Untitled Space** (`domain + N` smart fallback + 1-click Rename / AI name suggestion), and switching from an unbound window opens the target Space in a new window. Every tab is backed by IndexedDB, 500 coalesced snapshots/Space, a 7-day forward-op undo journal, and hourly profile-isolated local backups (`Downloads/Tabla/<profile>/` in Phase 1 under Chrome's extension sandbox; moving natively to `~/Library/Application Support/Tabla/backups/<profile>/` in Phase 2 via the Mac Companion). Local backups are **never deleted on uninstall by default** — Settings and uninstall notices clearly show the path so users decide manually.
3. **Organize with Saved Resources:** Named, collapsible Resource Sections per Space with `Open all`, `Close all`, `Open only`, live `- open` tab mirroring, and lossless JSON/HTML/Markdown export.
4. **Find anything & act instantly (`⌥S` / `⌥A` / `⌘K`):** Sub-10 ms local keyword search (MiniSearch BM25 + local frecency boost) upgraded in Phase 2 to Hybrid Keyword + On-Device Semantic Search, complete with Space-colored pills and filter chips. An in-app `Cmd+K` / `Ctrl+K` Command Palette lets keyboard-first users type `Mov`/`Sav` to autocomplete actions (Save/Move current tab, Switch Space, New Space, Close Space, etc.), and keyboard shortcuts are configurable wherever possible in Settings (plus a direct link to `chrome://extensions/shortcuts`).
5. **Migrate from Workona in seconds:** Lossless-as-possible Workona `userData-*.json` importer preserving Space Groups, active colors, archived Spaces, tabs, and resources, plus a post-import Duplicate Cleanup preview.
6. **AI-Native Assistance (Local-First + Optional Cloud):** macOS 26 Apple Intelligence (`FoundationModels`) auto-naming, tab-move suggestions, and reorganization + standalone extension BYO LLM / TypeSafe Jev System-1 keys + Claude Code MCP server (`tabla-mcp`) with bulk confirmation gates.
7. **Own Your Sync & Sharing:** Always-on local persistence + local folder/JSON sync; optional self-hosted Rust server (`tabla.pragnyalabs.com`), iCloud Drive folder sync, Google Drive `appDataFolder` OAuth, optional AES-256-GCM E2E encryption, and **zero-knowledge E2E encrypted** Google Drive-style read-only Share links (`/s/<token>#k=...`).
8. **Mobile Companion (Phase 4):** Offline-first SwiftUI iPhone app + Share Extension synced via self-hosted server or iCloud Drive.

## Explicit Non-Goals (Keep Tabla Focused)
- **Never add:** Automations, Space Templates, Doc Templates, auto-creating app content or auto-creating spaces, Docs, Notes, Chat (Slack), Tasks / My Tasks, Space custom property fields, Teams/Clients/multi-user editing, Connected Apps/plugins/default apps, a New Tab page override (dropped for v1), or Tab Suspender (deferred/removed for v1).

## UX & Engineering Principles
- **Workona muscle memory, fresh-eyes craft:** Familiar three-pane mental model and configurable shortcuts defaulting to `⌥S / ⌥A / ⌥N / ⌥D / ⌥W` plus an in-app `Cmd+K` / `Ctrl+K` Command Palette, reimagined with modern calm typography, clear hierarchy, tactile micro-interactions (hover peek, multi-select toolbar, 8 s Undo toast), Light + Dark mode, and zero context-locked Settings.
- **11 Data-Safety Invariants:** Non-destructive first-run (`meta.deviceId`), startup quiet freeze, shutdown 30 s burst freeze, two-sided global 1:1 re-binding, per-window fences + Web Locks + WAL, discard-after-commit + `tabs.onReplaced` tracking, mass-shrink guard, native discard only, first-class groups/pins/splits, strict incognito exclusion + `isRestorableUrl()` allowlist, and automatic external backups + never-clobber sync.
