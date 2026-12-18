# Tabla - Tab Manager

Free, open-source, self-hostable, AI-native tab and workspace manager inspired by Workona — built for speed, zero tab loss, local-first AI (Apple Intelligence on macOS, optional BYO LLM keys & TypeSafe Jev), MCP integration, hybrid keyword + semantic search, and flexible local/cloud sync.

> **Status:** Stage 0 — Competitive, UX, and architecture research (`docs/research/`) in progress prior to the master design document and phased implementation.

## Planned Architecture

- **Browser Extension (TypeScript MV3 + optional Rust/WASM search index):** Full window-to-Space workspace management, saved Resource sections, 200+ snapshot history, tab suspender, optional Side Panel & New Tab universal search, Workona JSON export importer, and Workona-compatible keyboard shortcuts.
- **macOS Companion (Swift, macOS 26+):** On-device Apple Intelligence (`FoundationModels`) for auto-naming, tab-move suggestions, and embeddings; local MCP server (Claude Code integration); local folder/JSON & iCloud/CloudKit bridge.
- **Self-Hostable Sync & Share Server (Rust):** Lightweight sync engine (target: Hetzner), Google Drive-style read-only Space sharing with web preview & 1-click import, plus configurable Google Drive AppData / local folder sync.
- **iPhone Companion (planned Phase 4):** Mobile access to synced Spaces, Resources, and universal search.

## License

MIT — see [LICENSE](LICENSE).
