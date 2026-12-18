# 01 — Workona: Website, Help Docs & Changelog Research

Research for **Tabla – Tab Manager** (open-source, self-hostable, AI-native Workona alternative for macOS + Chromium browsers).
Compiled 2026-12-17 from Workona's public site, help center, training guide, store listings and third-party reviews.

**How to read this:** every claim carries a source link. Lines marked **[Inferred]** are my reading of the sources, not something Workona states. Lines marked **[Not documented]** mean I could not find the detail publicly; confirming it needs a hands-on test of the extension.

### Source index (primary)

| Key | URL |
|---|---|
| H-TM | https://workona.com/help/tab-manager/ |
| H-SP | https://workona.com/help/spaces/ |
| H-RS | https://workona.com/help/resources/ |
| H-SE | https://workona.com/help/search/ |
| H-SC | https://workona.com/help/shortcuts/ |
| H-NT | https://workona.com/help/new-tab/ |
| H-EX | https://workona.com/help/extensions/ |
| H-MA | https://workona.com/help/manage-account/ |
| H-HOW | https://workona.com/help/how-to-use-workona/ |
| TG | https://workona.com/training/guides/individual/ |
| PROD | https://workona.com/product/ |
| PRICE | https://workona.com/pricing/ |
| TS | https://workona.com/tab-suspender/ |
| CWS-TM | https://chromewebstore.google.com/detail/tab-manager-by-workona/ailcmbgekjpnablpdkmaaccecekgdhlh |
| CWS-TS | https://chromewebstore.google.com/detail/tab-suspender-by-workona/kkahjkjjcepelnnikconblkonolboiok |
| AMO | https://addons.mozilla.org/en-US/firefox/addon/workona/versions/ |
| W2 | https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792 (Workona 2.0 launch post, CEO) |
| PR18 | https://workona.com/press-releases/workona-brings-order-to-your-work-in-the-browser/ |
| TT | https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager (third party; read the v3.1.35 extension code) |

Secondary sources are cited inline.

---

## Executive Summary

Workona began in 2018 as a browser **tab/workspace manager** ([PR18](https://workona.com/press-releases/workona-brings-order-to-your-work-in-the-browser/)). Since then it has repositioned as a **"unified workspace" for teams**: spaces now hold Google Drive folders, Slack channels, task lists, notes, tasks, templates and automations ([H-HOW](https://workona.com/help/how-to-use-workona/), [PROD](https://workona.com/product/)). Tab management is now labelled **"optional"** in its own setup guide ([H-HOW](https://workona.com/help/how-to-use-workona/)). That shift is Tabla's opening: a focused, local-first tab and space manager without the team-suite clutter.

Mechanics Tabla must match:

1. **Space = named virtual window.** Only the current space's tabs show in the window. Switching spaces moves the old tabs into a hidden, minimized window, so they come back without reloading ([H-TM](https://workona.com/help/tab-manager/), [W2](https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792)).
2. **Continuous autosave + per-space session history**, with hourly backup snapshots, 90-day retention on Pro, and restore of a whole session or single tabs ([H-TM](https://workona.com/help/tab-manager/), [PROD](https://workona.com/product/), [H-EX](https://workona.com/help/extensions/)).
3. **Saved Resources** in named sections inside each space: open all, close all, "open only", drag and drop, multiselect, auto-rename ([H-RS](https://workona.com/help/resources/)).
4. **Universal search** (Opt+S) over open tabs, history, saved items and Drive, with "switch to tab" across spaces, recent-tab MRU and app filters ([H-SE](https://workona.com/help/search/)).
5. **Tab suspension** by tab-count limit (default 25) or idle time. It skips the active tab, audible tabs, a URL/domain exclusion list and pages with in-progress input. It uses native `chrome.tabs.discard` ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)). Spaces open with their tabs **pre-suspended** ([W2](https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792)).
6. **Global Option-key shortcuts:** Opt+S search, Opt+A switch space / last tab, Opt+N new temp session or doc, Opt+D save/move the current tab, Opt+W close the space ([H-TM](https://workona.com/help/tab-manager/), [H-SE](https://workona.com/help/search/)).

Known Workona pain points, which Tabla can turn into differentiators (from [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager), a third-party review aggregating user reports):
- tabs lost after crashes or double restores;
- sync conflicts across computers;
- the confusing hidden-tabs window in the Dock and Alt-Tab;
- conflicts with Chrome tab groups;
- pinned tabs coming back unpinned;
- a dated UI;
- the free plan capped at 5 spaces;
- a stale Firefox build (last update May 2025, per [AMO](https://addons.mozilla.org/en-US/firefox/addon/workona/versions/));
- an account required for everything.

### Feature Parity Map (for Tabla)

| Workona capability | Where documented | Tabla recommendation |
|---|---|---|
| Spaces (create/rename/delete/archive) | [H-SP](https://workona.com/help/spaces/) | **Must** |
| Sections in sidebar (group spaces) | [H-SP](https://workona.com/help/spaces/), [TG](https://workona.com/training/guides/individual/) | **Must** |
| Open vs closed spaces; close = autosave+close tabs | [H-TM](https://workona.com/help/tab-manager/) | **Must** |
| Switch space in same window (hide tabs) / Cmd-click for new window / setting "open in separate windows" | [H-TM](https://workona.com/help/tab-manager/) | **Must** (keep both modes) |
| Hidden minimized tab-cache window | [H-TM](https://workona.com/help/tab-manager/), [W2](https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792) | **Rethink:** a pain point; prefer discard + recreate, or Chrome tab-group collapse |
| Temporary "browsing session" (unsaved space) + save by naming | [H-TM](https://workona.com/help/tab-manager/) | **Must** |
| Save entire window as space | [CWS-TM](https://chromewebstore.google.com/detail/tab-manager-by-workona/ailcmbgekjpnablpdkmaaccecekgdhlh) | **Must** |
| Tabs view: move, save, close, send, multiselect, sort, dedupe | [H-TM](https://workona.com/help/tab-manager/) | **Must** (skip "send") |
| Pinned tabs persist across space switches (browser-native) | [H-TM](https://workona.com/help/tab-manager/) | **Must**, and fix the unpin bug |
| Resources + resource sections, open all / close all / open only | [H-RS](https://workona.com/help/resources/) | **Must** |
| Auto-renamed resources (tracks page title) | [H-RS](https://workona.com/help/resources/) | **Should** |
| Session autosave + history snapshots + selective restore | [H-TM](https://workona.com/help/tab-manager/) | **Must** (local, unlimited) |
| Multi-device sync with merge prompt | [H-TM](https://workona.com/help/tab-manager/) | **Later** (self-host sync server) |
| Universal search (tabs, history, saved, Drive) | [H-SE](https://workona.com/help/search/) | **Must** (skip Drive; add AI semantic search) |
| Tab suspension (auto + manual + exceptions) | [H-EX](https://workona.com/help/extensions/), [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager) | **Must** |
| New Tab page with search + spaces | [H-NT](https://workona.com/help/new-tab/) | **Should** (optional) |
| Keyboard shortcuts (rebindable) | [H-SC](https://workona.com/help/shortcuts/) | **Must** |
| Data export | [H-MA](https://workona.com/help/manage-account/) | **Must** (plus import from Workona/OneTab/Toby) |
| Space properties fields | [H-SP](https://workona.com/help/spaces/) | **Skip** |
| Share spaces / teams / real-time presence | [TG](https://workona.com/training/guides/individual/), [PRICE](https://workona.com/pricing/) | **Skip** (maybe export/share link later) |
| Notes, Tasks, My Tasks, Tasks extension | [TG](https://workona.com/training/guides/individual/), [H-EX](https://workona.com/help/extensions/) | **Skip** |
| Space templates, automations, doc templates, auto-create spaces, Zapier | [PROD](https://workona.com/product/) | **Skip** |
| Connected apps (Drive, Slack, Asana, Trello…) | [H-HOW](https://workona.com/help/how-to-use-workona/) | **Skip** |

---

## 1. Core Tab & Space Management: Mechanics & Edge Cases

### 1.1 Data model (as exposed in the UI)

```
Account
 └─ Sidebar
     ├─ Section (named group of spaces; user-created; drag/drop; rename/delete)   [H-SP]
     │   └─ Space
     │       ├─ Tabs view        (private; the live/autosaved tab session)        [H-TM]
     │       │    └─ Session history (snapshots; unlimited sessions; hourly backups) [H-TM]
     │       ├─ Resources view   (saved links/files in Resource Sections)         [H-RS]
     │       │    └─ Resource Section (name, optional description)
     │       │         └─ Resource (URL/file, name: auto or custom)
     │       ├─ Notes view       (out of scope)
     │       ├─ Tasks view       (out of scope)
     │       └─ Property fields  (out of scope)
     ├─ Archive (archived spaces; Pro only)                                       [H-SP]
     └─ Templates (out of scope)                                                  [H-HOW]
```

- Sections group spaces in the sidebar. You create one with `+` → `New section`, or by dragging spaces to a dropzone at the bottom of the sidebar. Hovering over a section shows a `+` that creates a space directly inside it ([H-SP](https://workona.com/help/spaces/)).
- "You can think of spaces as saved browser windows with names" ([H-TM](https://workona.com/help/tab-manager/)).
- The 2018 launch let users **name and colour-code** workspaces ([TechPP 2018](https://techpp.com/2018/08/17/workona-workspaces-google-chrome-extension/)). **[Not documented]** The current help center says nothing about space colours or icons, so check the current UI by hand before treating colours or icons as parity items.

### 1.2 The Workona tab (control surface)

- Installing the Tab Manager pins a `workona.com` tab at the far left of **every** browser window. Spaces are managed there, and visiting workona.com reopens it if it goes missing ([H-EX](https://workona.com/help/extensions/)). The UI is a web app (dark sidebar, then Tabs/Resources/Notes/Tasks), not a Chrome side panel ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)).
- **[Inferred] Tabla implication:** a Chrome `side_panel` (or a native macOS companion) avoids burning a pinned-tab slot per window and keeps the UI next to the page.

### 1.3 Opening, switching, closing spaces

| Action | Behaviour | Source |
|---|---|---|
| Click space in sidebar | Opens in the **current window** by default. The previous space's tabs are hidden, not closed. | [H-TM](https://workona.com/help/tab-manager/) |
| Cmd-click (Ctrl-click on Windows) | Opens the space in a **separate window**. The setting `Open spaces in separate windows` makes this the default. | [H-TM](https://workona.com/help/tab-manager/), [H-NT](https://workona.com/help/new-tab/) |
| Switch back | Tabs "don't need to reload and are exactly as you left them" because they were hidden. | [H-TM](https://workona.com/help/tab-manager/) |
| Close space (`x` next to the name, or Opt+W) | Tabs are autosaved and closed. Reopening restores them "exactly as you left them". | [H-TM](https://workona.com/help/tab-manager/) |
| Open a closed space | The most recent session opens automatically, with tabs **pre-suspended** (loaded on click). | [H-TM](https://workona.com/help/tab-manager/), [W2](https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792) |
| Open a space by URL | Each space has a URL (the share link), so it can be opened from anywhere. | [H-TM](https://workona.com/help/tab-manager/) |
| New browsing session | `+` → `New browsing session` (or Opt+N) creates an **unsaved space** with a new tab. To save it, type a name in the `Unsaved` field. Workona pitches this as a replacement for Cmd+N. | [H-TM](https://workona.com/help/tab-manager/) |
| Any unsaved window | Opening workona.com in any unsaved browser window lets you save that window as a space. | [H-TM](https://workona.com/help/tab-manager/), [CWS-TM](https://chromewebstore.google.com/detail/tab-manager-by-workona/ailcmbgekjpnablpdkmaaccecekgdhlh) |

**Open vs. closed state.** A space is "open" while it has a live session, whether shown in a window or hidden in the cache. Opt+A "toggle[s] between your open spaces" ([H-TM](https://workona.com/help/tab-manager/)). **[Not documented]** The help center does not say whether open spaces are grouped at the top of the sidebar or get a distinct style. The brief asks for "open spaces grouped at top", so confirm in the live UI. Third-party descriptions mention only a "dark sidebar" listing spaces ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)).

### 1.4 Single window vs. multi-window: the hidden tab cache

- **Workona 1.0 (2018):** one real browser window per open workspace ([W2](https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792)).
- **Workona 2.0 (Nov 2018):** introduced the **tab cache**, "a single window … permanently minimized and automatically managed by Workona". On a switch, the old space's tabs move into the cache and the new space's tabs move out. The result is "unlimited 'windows' with only two windows open in actuality" ([W2](https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792)).
- **Current help** ([H-TM](https://workona.com/help/tab-manager/)):
  - With the `Open spaces in the current window` setting, inactive tabs move to a hidden, minimized window.
  - The window is "safe to close at any time". The only cost is that tabs reload next time.
  - The setting `Hide the previous tabs in a minimized window` can be unchecked, so previous tabs are closed instead of hidden. Alternatively, switch to `Open spaces in new windows`.
- **Edge case / pain point:** the hidden window shows in the Dock, taskbar and Alt-Tab. Users close it by mistake, which is one route to lost tabs ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)).
- **[Inferred] Tabla design note:** on macOS + Chromium, consider three options:
  - (a) close and recreate tabs from the snapshot, with discarded placeholders;
  - (b) keep tabs in a collapsed, hidden Chrome tab group;
  - (c) keep the cache window but hide it from the Dock via the native companion app.

  Whichever you pick, make it explicit in settings.

### 1.5 Pinned, audio and active tabs

- **Pinned tabs:** Workona tells users to pin tabs that should "persist when you switch spaces" (email, calendar) ([H-TM](https://workona.com/help/tab-manager/), [TG](https://workona.com/training/guides/individual/)). Pinned tabs are therefore global per window and not owned by a space. A reported bug: pinned tabs came back unpinned ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)).
- **Audio and active tabs:** suspension never touches the current tab or tabs playing sound ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)). **[Not documented]** Whether an audible tab keeps playing when its space is switched away. In a hidden window it would keep playing; Tabla should define this explicitly (for example, offer "keep audible tabs in current window").
- **Chrome tab groups:** Workona needs an **optional** `tabGroups` permission. Users report hand-built groups disappearing after setup ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)).
- **Permissions (v3.1.35 code read by TT):**
  - required: `tabs`, `history`, `storage`, `unlimitedStorage`, `contextMenus`;
  - optional: `tabGroups`, `system.memory`.

  ([TT/OneTab-Toby-Workona comparison](https://tooltivity.com/extensions/compare/onetab-vs-sidetab-pro-vs-workona-tab-manager))

### 1.6 Tabs view operations (inside a space)

Source for this whole table: [H-TM](https://workona.com/help/tab-manager/).

| Operation | UI | Keyboard (with tabs selected) |
|---|---|---|
| Save tab(s) as resource | `Save` button on hover | `D` |
| Move tab(s) to another space | `Move` button; drag onto a sidebar space; drop on the blue dropzone at the top of the sidebar → **new space** | `→` (right arrow) |
| Close tab(s) | `x` | `Delete` |
| Send tab(s) via email/Slack | `Send` | `C` |
| Multiselect | Shift-click enters multiselect mode, then checkboxes; Shift/Cmd work as in the OS | — |
| Close duplicate tabs | `⋮` → `Close duplicate tabs` | — |
| Sort | `⋮` → `Sort alphabetically` / `Sort by domain` | — |
| Suspend all tabs | `⋮` → `Suspend all tabs` | — |

### 1.7 Resources & resource sections

Source for this whole section: [H-RS](https://workona.com/help/resources/).

- **Add a resource:** with a section's `+`, pick:
  - `Chrome/Edge/Firefox` (current tabs or history);
  - `URL` (paste);
  - `My Computer` (file upload; you can also drag a file onto a section);
  - `Google Drive`.

  From any tab, the extension popup has a Space dropdown and a Section dropdown, then `Save resource`.
- **Auto-rename:** a resource saved with its default tab title updates its name when the page title changes (for example, a renamed Google Doc). A custom name never changes on its own.
- **Open:**
  - Click a resource to open it. An open resource shows a **blue bar** on the left.
  - Clicking a resource that is already open focuses the existing tab. Cmd-click opens a second copy.
- **Open all / Close all** per section. **Open only** (split button) replaces the space's current tabs with that section's resources. It is aimed at repeat workflows: demos, dashboards, monthly reconciliation.
- **Move:** drag to reorder, or drag onto a sidebar space to move it to another space. Shift-click to multiselect.
- **Delete:** trash icon, or Cmd+Delete (Ctrl+Backspace) with resources selected.
- **Send:** airplane icon (email/Slack), or `C`.
- **Sections:**
  - `+ Resource section` creates one; dragging resources onto that button creates a section with them in it.
  - `⋮` → Rename / Add description / Delete section.
  - Drag a section to reorder it, or drag it onto a sidebar space to move the whole section to another space.

### 1.8 Archive vs. delete

- **Archive** (Pro only): `⋮` next to the space → `Archive`. Unarchive from **Archive** at the bottom of the sidebar ([H-SP](https://workona.com/help/spaces/)).
- **Delete:** `⋮` → `Delete` ([H-SP](https://workona.com/help/spaces/)). **[Not documented]** Whether there is a trash or undo window after deleting.
- **Section delete:** `⋮` → `Delete` ([H-SP](https://workona.com/help/spaces/)). **[Not documented]** What happens to the spaces inside it.

### 1.9 Other mechanics

- **Split view** in a space shows two of Tabs/Resources/Notes/Tasks side by side. Cmd-click a view name to open it in the right column ([H-SP](https://workona.com/help/spaces/)).
- **Space properties:** custom fields (Text, Date, Single-select) shown in the space header ([H-SP](https://workona.com/help/spaces/), [Properties](https://workona.com/help/properties/)). Out of scope.
- **Privacy split:** tabs are always private. Resources, notes and tasks in shared spaces are shared ([TG](https://workona.com/training/guides/individual/)).
- **Plan limits:**
  - the free plan caps users at **5 spaces** ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager));
  - Pro has unlimited spaces and sections plus 90-day session backups ([PRICE](https://workona.com/pricing/));
  - Pro costs $7/mo billed yearly or $9 monthly, with 50% off for education and nonprofits ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)).

---

## 2. Complete Keyboard Shortcuts Inventory

Workona's global shortcuts are Chrome `commands` registered by the Tab Manager or Tasks extension, and they work from any tab. The full list is under profile → `Shortcuts`. They can be rebound through `Change shortcut keys`, which links to `chrome://extensions/shortcuts`. Rebinding helps users who type accented characters with Option/Alt ([H-SC](https://workona.com/help/shortcuts/)). Chrome caps an extension at **4 suggested default** command keys, so a few of the defaults below may need to be assigned manually. **[Inferred]**

### 2.1 Global (browser-wide) shortcuts

| Action | macOS | Windows/Linux | Notes | Source |
|---|---|---|---|---|
| Universal search (tabs, history, Workona, Drive) | `⌥S` | `Alt+S` | Pitched as a replacement for Cmd+T | [H-SE](https://workona.com/help/search/), [blog](https://workona.com/blog/switch-tabs-chrome-shortcut/) |
| Switch spaces (toggle between open spaces) | `⌥A` | `Alt+A` | Opens the switcher | [H-TM](https://workona.com/help/tab-manager/) |
| Jump to last tab (toggle two most recent tabs, across spaces) | `⌥A` then `Return` | `Alt+A` then `Enter` | Repeat to toggle back | [H-SE](https://workona.com/help/search/) |
| New space / temporary browsing session / new doc ("New space or doc") | `⌥N` | `Alt+N` | Same command creates a temp session or opens "create doc" | [H-TM](https://workona.com/help/tab-manager/), [H-SE](https://workona.com/help/search/), [H-SC](https://workona.com/help/shortcuts/) |
| Save or move current tab (opens extension popup) | `⌥D` | `Alt+D` (one help passage says `Alt+T`) | Type a space name, then `Return` twice to move; `Return` once to save as resource | [H-TM](https://workona.com/help/tab-manager/), [H-RS](https://workona.com/help/resources/), [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager) |
| Close current space | `⌥W` | `Alt+W` | "Set up" wording means it may need manual assignment | [H-TM](https://workona.com/help/tab-manager/) |
| Tasks: add or manage tasks | [Not documented] | [Not documented] | Tasks extension (out of scope) | [H-SC](https://workona.com/help/shortcuts/) |
| Tasks: open My Tasks | [Not documented] | [Not documented] | Out of scope | [H-SC](https://workona.com/help/shortcuts/) |

> Inconsistency: the Tab Manager help article gives Windows `ALT + T` for saving a resource and `ALT + D` for moving a tab. Both use the same popup command, so `Alt+D` is almost certainly correct and `Alt+T` a typo; Tooltivity reports `Alt+T` for Windows. Check against `chrome://extensions/shortcuts` with the extension installed.

### 2.2 In-app shortcuts (inside the Workona tab / search)

| Context | Key (macOS / Win) | Action | Source |
|---|---|---|---|
| Search results | `Return` / `Enter` | Open the selected result; for an open tab, **switch to it** (even in another space) | [H-SE](https://workona.com/help/search/) |
| Search results | `⌘Return` / `Ctrl+Enter` | Open another copy in the current space | [H-SE](https://workona.com/help/search/), [H-NT](https://workona.com/help/new-tab/) |
| New Tab page | `Tab` | Focus the find-and-create bar | [H-NT](https://workona.com/help/new-tab/), [H-EX](https://workona.com/help/extensions/) |
| Tabs view (selected) | `D` | Save as resource | [H-TM](https://workona.com/help/tab-manager/) |
| Tabs view (selected) | `→` | Move to space | [H-TM](https://workona.com/help/tab-manager/) |
| Tabs view (selected) | `Delete` | Close tabs | [H-TM](https://workona.com/help/tab-manager/) |
| Tabs / Resources (selected) | `C` | Send | [H-TM](https://workona.com/help/tab-manager/), [H-RS](https://workona.com/help/resources/) |
| Resources (selected) | `⌘Delete` / `Ctrl+Backspace` | Delete resources | [H-RS](https://workona.com/help/resources/) |
| Tabs / Resources | `Shift`-click | Enter multiselect; then Shift/Cmd range and toggle | [H-TM](https://workona.com/help/tab-manager/), [H-RS](https://workona.com/help/resources/) |
| Sidebar | `⌘`-click / `Ctrl`-click space | Open space in a new window | [H-TM](https://workona.com/help/tab-manager/) |
| Resource | `⌘`-click / `Ctrl`-click | Open a second copy instead of focusing the existing tab | [H-RS](https://workona.com/help/resources/) |
| Space header | `⌘`-click / `Ctrl`-click view name | Open that view in split view | [H-SP](https://workona.com/help/spaces/) |
| Create space dialog | `Return` / `Enter` | Create | [H-SP](https://workona.com/help/spaces/) |
| Extension popups | `Tab`, `Space`, `Return` | Fully keyboard-navigable | [H-EX](https://workona.com/help/extensions/) |

**[Inferred] Tabla gaps worth filling:**
- no documented shortcut to jump to space N;
- no next/previous space;
- no shortcut to restore the last closed space;
- no "suspend current tab" global key.

Also consider avoiding Option-letter defaults on macOS, because they collide with typing special characters ([H-SC](https://workona.com/help/shortcuts/)).

---

## 3. Settings & Configuration Workona Exposes

Settings open from the gear at the bottom of the sidebar. Account, Billing, Upgrade and Shortcuts sit under the profile/initials menu ([H-MA](https://workona.com/help/manage-account/), [H-SC](https://workona.com/help/shortcuts/)).

| Area | Setting | Detail | Source |
|---|---|---|---|
| **Tab Management** | Enable tab management (master switch) | Off by default for team-oriented signups; per user. Spaces work without it (resources, notes and tasks only). | [H-TM](https://workona.com/help/tab-manager/), [TG](https://workona.com/training/guides/individual/) |
| | Open spaces in current window vs. `Open spaces in separate windows` | Default is current window. Cmd-click overrides per click. | [H-TM](https://workona.com/help/tab-manager/), [H-NT](https://workona.com/help/new-tab/) |
| | `Hide the previous tabs in a minimized window` | Unchecked means previous space's tabs are closed instead of hidden | [H-TM](https://workona.com/help/tab-manager/) |
| **Tab suspension** | Master switch + "select the tab suspension features you want" + Save | In-app page under Settings → `Tab suspension` | [H-TM](https://workona.com/help/tab-manager/) |
| | Auto-suspend mode | (a) keep N most recent tabs active (default 25), or (b) suspend after an elapsed idle time | [CWS-TS](https://chromewebstore.google.com/detail/tab-suspender-by-workona/kkahjkjjcepelnnikconblkonolboiok), [quantrimang](https://quantrimang.com/cong-nghe/cach-dung-workona-tab-suspender-dong-bang-tab-180430), [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager) |
| | Exclusions | "Never suspend tabs from this list" (URLs); popup: `Never suspend this URL` / `Never suspend this domain` | [H-EX](https://workona.com/help/extensions/), [quantrimang](https://quantrimang.com/cong-nghe/cach-dung-workona-tab-suspender-dong-bang-tab-180430) |
| **New Tab** (separate extension) | Background: image (daily random from chosen categories; refresh button) or colour | — | [H-NT](https://workona.com/help/new-tab/) |
| | Clock settings | — | [H-NT](https://workona.com/help/new-tab/) |
| | Disable the new tab | — | [H-NT](https://workona.com/help/new-tab/) |
| **Shortcuts** | View list; `Change shortcut keys` → browser shortcut settings | — | [H-SC](https://workona.com/help/shortcuts/) |
| **Export data** | `Begin export` → re-auth → decrypt → `Download my data` | JSON; includes spaces, sections and resources (per a third-party importer) | [H-MA](https://workona.com/help/manage-account/), [tabExtend import guide](https://www.tabextend.com/guide/import) |
| **Account** | Email, name, avatar, deactivate/delete (permanent server deletion) | — | [H-MA](https://workona.com/help/manage-account/) |
| **Billing / Upgrade** | Plans: Free / Pro / Team (min 3, ≤25) / Enterprise | — | [PRICE](https://workona.com/pricing/), [Billing](https://workona.com/help/subscriptions-billing/) |
| **Tasks extension** | `Auto-attach current tab` checkbox | Out of scope | [H-EX](https://workona.com/help/extensions/) |
| **Privacy/Sync** | No user toggle documented. Data is always cloud-synced, AES-256 encrypted, SOC 2 Type II. | — | [CWS-TM](https://chromewebstore.google.com/detail/tab-manager-by-workona/ailcmbgekjpnablpdkmaaccecekgdhlh) |
| **Appearance** | [Not documented] No theme or density settings are documented for the main app (it has a dark sidebar). Users asked for a way to turn off pop-up notifications. | — | [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager) |
| **Import** | [Not documented] No import from OneTab, Toby or bookmarks found. The only path in is saving existing windows as spaces. | — | — |

**[Inferred] Tabla opportunities:**
- local-only mode with no account;
- appearance settings (theme, density, sidebar width);
- importers for Workona JSON, OneTab, Toby, Session Buddy and bookmarks;
- a configurable snapshot cadence and retention.

---

## 4. Tab Suspender & Backup/Restore Mechanics

### 4.1 Suspension

- **Two delivery forms:**
  - suspension built into the Tab Manager, configured under Settings → Tab suspension ([H-TM](https://workona.com/help/tab-manager/));
  - a standalone **Tab Suspender by Workona** extension, v3.1.0 on Chrome, last updated June 18, 2024 ([CWS-TS](https://chromewebstore.google.com/detail/tab-suspender-by-workona/kkahjkjjcepelnnikconblkonolboiok)).
- **How it works now:** it uses the browser's **native tab discarding**, so a sleeping tab reloads as the real page when clicked. There is no `chrome-extension://` placeholder URL, which means uninstalling cannot destroy tabs ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager), [TS](https://workona.com/tab-suspender/) "Never lose tabs… never locked into our system").
- **History:**
  - Workona 2.0 (2018) shipped "pre-suspended" tabs when opening a workspace, all sharing one process, plus **Suspend All Tabs**. On 100 tabs, memory fell from 17.2 GB by >95% ([W2](https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792)).
  - Once The Great Suspender was removed (2021), Workona's suspender gained a built-in **repair for broken Great Suspender tabs** ([Workona page](https://workona.com/pages/the-great-suspender-malicious-chrome-extension/)).
- **Auto-suspend triggers:**
  - **Tab count:** suspend everything except the N most recently used tabs. **Default N = 25** ([quantrimang](https://quantrimang.com/cong-nghe/cach-dung-workona-tab-suspender-dong-bang-tab-180430), [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)).
  - **Elapsed time:** idle duration chosen by the user ([CWS-TS](https://chromewebstore.google.com/detail/tab-suspender-by-workona/kkahjkjjcepelnnikconblkonolboiok)). **[Not documented]** The exact list of time options.
  - Suspension is **off until enabled** in the Tab Manager ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)). The standalone suspender recommends keeping auto-suspend on ([H-EX](https://workona.com/help/extensions/)).
- **Built-in exceptions:** the active tab, tabs playing audio, user URL/domain exception lists, and pages with in-progress input (for example, the WordPress editor) ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)). **[Not documented]** Whether **pinned tabs** are exempt. Tabla should make that a toggle, on by default.
- **Manual actions:**
  - popup: `Suspend this tab`, `Suspend all other tabs`, `Never suspend this URL`, `Never suspend this domain` ([H-EX](https://workona.com/help/extensions/));
  - Tabs view `⋮` → `Suspend all tabs` ([H-TM](https://workona.com/help/tab-manager/)).
- **Unsuspend:** automatic when the tab is clicked ([TS](https://workona.com/tab-suspender/)).

### 4.2 Autosave, session history, backup snapshots

- **Autosave:** "Every tab in a space is autosaved" continuously ([H-HOW](https://workona.com/help/how-to-use-workona/), [H-SP](https://workona.com/help/spaces/)).
- **Session vs. snapshot:**
  - Workona "records **unlimited sessions per space**, and creates **backup snapshots for each hour of active work**" ([H-TM](https://workona.com/help/tab-manager/)).
  - "Hourly backup snapshots of your tabs to the cloud" ([H-EX](https://workona.com/help/extensions/)).
  - The blog calls them "frequent snapshots" ([blog](https://workona.com/blog/how-to-save-all-open-tabs-in-google-chrome/)).
- **Retention:** "restore any past session within a space for up to **90 days**" ([PROD](https://workona.com/product/)). The 90-day backups are a **Pro** feature ([PRICE](https://workona.com/pricing/), [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)). **[Not documented]** Free-tier retention.
- **Restore UX** ([H-TM](https://workona.com/help/tab-manager/)):
  1. Opening a space automatically restores its most recent session.
  2. For older sessions, `⋮` (upper right of the space) opens session history, and the `«` button pages back through older sessions.
  3. `Restore tabs` restores the whole session; clicking individual tabs restores only those (selective restore).
- **Multi-device merge** ([H-TM](https://workona.com/help/tab-manager/)):
  - The latest session from any device or browser opens automatically.
  - If the same space is open on two computers at once, a `Changes from your other computer` banner appears with `Apply changes` (merge), a per-change checkbox to exclude items, and `Ignore`.
  - "Spaces only have one primary session."
- **Failure modes reported:** lost tabs or spaces after a crash or restart when Chrome's own restore and Workona's restore run at the same time; stale or duplicate tabs from sync conflicts ([TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager)).
- **[Inferred] Tabla design implications:**
  - Make the local store (IndexedDB/SQLite in the native companion) the source of truth, with an append-only event log plus periodic snapshots.
  - On browser startup, detect Chrome's "continue where you left off" and reconcile deterministically. Never double-restore.
  - Retention should be configurable (for example, keep all snapshots for 7 days, then daily for 90 days).
  - Show a diff before restore.

---

## 5. Search & Filtering

Source: [H-SE](https://workona.com/help/search/), [H-NT](https://workona.com/help/new-tab/), [blog](https://workona.com/blog/switch-tabs-chrome-shortcut/), [CWS-TM](https://chromewebstore.google.com/detail/tab-manager-by-workona/ailcmbgekjpnablpdkmaaccecekgdhlh).

- **Entry points:**
  - the search bar at the top of every space;
  - global `⌥S` / `Alt+S` from any tab;
  - the New Tab page (`Tab` key to focus).
- **Scopes:**
  - open tabs in **all spaces**;
  - browser history ("previously open tabs");
  - everything saved in Workona: spaces, resources, notes, tasks;
  - Google Drive (all files);
  - other connected apps.
- **Empty query = MRU list:** the most recent tabs, excluding the current one, ordered by recency. `⌥A` then `Return` toggles between the last two tabs.
- **Switch-to-tab:** `Return` on an open-tab result focuses the existing tab even if it is in another space, which implies a space switch. `⌘Return` opens a copy in the current space instead.
- **Filters:**
  - click an app icon under the field, or type the app name (`Google Drive`, `Airtable`, `Trello`) followed by a query;
  - type `resources`, `tasks` or `notes` to filter by type (in New Tab the syntax is `/resources`).
- **Create from search:** type `new` (New Tab: `/new`) to create a Google Doc, Zoom meeting, Figma file, Slack channel, Asana task and so on. This is out of scope for Tabla.
- **Keyboard navigation:** arrow selection with Return/Enter is implied. Extension popups are fully navigable with `Tab` / `Space` / `Return` ([H-EX](https://workona.com/help/extensions/)).
- **[Inferred] Tabla opportunities:**
  - fuzzy ranking with space and recency boosts;
  - local full-text search of page content and titles;
  - AI semantic search ("that article about vector DBs last week");
  - typed prefixes (`s:` spaces, `r:` resources, `h:` history, `t:` open tabs);
  - search of archived and closed spaces' session history.

---

## 6. Workona Release Notes / Changelog Timeline

**Workona publishes no public changelog or release notes.** I found no `/changelog`, `/updates` or "What's New" page on workona.com, and the help center has no release-notes article. The timeline below is rebuilt from launch posts, press, store listings and add-on version histories.

| Date | Event / version | Notable features | Source |
|---|---|---|---|
| 2017 | Company founded (Palo Alto → San Mateo → San Luis Obispo) | — | [Exa company record via workona.com result]; developer address on [CWS-TM](https://chromewebstore.google.com/detail/tab-manager-by-workona/ailcmbgekjpnablpdkmaaccecekgdhlh) |
| 2018-08-07 | **Public launch (Workona 1.0)**, Chrome only | Workspaces as "smart browser windows" that autosave tabs; shared workspaces with real-time collaboration and presence; tab sync (including viewing desktop tabs from mobile); search to jump to tabs, apps and workspaces; custom new tab page; named, colour-coded workspaces | [PR18](https://workona.com/press-releases/workona-brings-order-to-your-work-in-the-browser/), [Medium launch](https://medium.com/@qmorgan/working-in-the-browser-sucks-d2e97c60149c), [TechCrunch](https://techcrunch.com/2018/08/10/workona-helps-web-workers-finally-close-all-those-tabs/), [TechPP](https://techpp.com/2018/08/17/workona-workspaces-google-chrome-extension/) |
| 2018-11-01 | **Workona 2.0** | Tab suspension built in (workspaces open pre-suspended); **tab cache** (single minimized window, so "unlimited virtual windows"); **Suspend All Tabs** (>95% memory cut in the CEO's test). 100,000+ workspaces created in 3 months. | [W2](https://medium.com/@qmorgan/keeping-chrome-light-on-its-feet-3f80ac2a3792), [LinkedIn](https://www.linkedin.com/posts/workona_keeping-chrome-light-on-itsfeet-activity-6463876287269343232-LOqV) |
| 2019-12-05 | $6M seed (total funding ≈ $12M) | — | Exa company record (workona.com search result) |
| 2020 (by Aug–Dec) | Firefox and Edge extensions; Safari "coming soon" | Multi-browser support; tab-count-based suspension noted by users | [technologyforyou 2020](https://www.technologyforyou.org/too-many-browser-tabs-this-favorite-extension-is-the-perfect-solution/), [natterstefan 2020](https://blog.natterstefan.me/manage-your-chrome-tabs-like-a-pro-with-workona-week-3420-in-review) |
| ~2021 (Product Hunt) | **Workona Tab Suspender** standalone extension | Auto-suspend by tab count or time; URL/domain exclusions; Great Suspender tab repair after Google removed The Great Suspender (Feb 2021) | [Product Hunt](https://hunted.space/product/workona/launches/workona-tab-suspender), [quantrimang 2021-04](https://quantrimang.com/cong-nghe/cach-dung-workona-tab-suspender-dong-bang-tab-180430), [Great Suspender page](https://workona.com/pages/the-great-suspender-malicious-chrome-extension/), [AMO TS 2021-08-27](https://addons.mozilla.org/en-GB/firefox/addon/workona-tab-suspender/) |
| 2021–2022 | **Workona Tasks** + Tasks extension; My Tasks; Notes in spaces | Lightweight tasks built for the browser (video April 2022); Google Docs creation announcement (June 2022) | [LinkedIn company posts 2022-04-18, 2022-06-22](https://linkedin.com/company/workona), [droidwin 2023](https://droidwincoe.pages.dev/posts/too-many-browser-tabs-this-impressive-extension-is-my-favorite-solution/) |
| 2022 | "Chrome's Favorite Tab Manager of 2022" (Google Chrome team pick). "Workspaces" renamed "spaces" around this period **[Inferred from terminology change between 2021 and current docs]**. | — | [CWS-TM](https://chromewebstore.google.com/detail/tab-manager-by-workona/ailcmbgekjpnablpdkmaaccecekgdhlh) |
| 2022-10-20 | Firefox **v2.22.3** | Last 2.x build | [AMO](https://addons.mozilla.org/en-US/firefox/addon/workona/versions/) |
| 2023-10-30 | Firefox **v3.1.16** (3.x line; MV3-era rewrite) | Workona states it is fully Manifest V3 compliant | [AMO](https://addons.mozilla.org/en-US/firefox/addon/workona/versions/), [MV3 blog](https://workona.com/blog/cluster-tab-manager-replacement/) |
| 2023-11-03 → 2024-02-23 | Firefox v3.1.17, 3.1.20 (Dec 1), 3.1.22 (Jan 8), 3.1.23 (Feb 23) | Maintenance (no notes published) | [AMO](https://addons.mozilla.org/en-US/firefox/addon/workona/versions/) |
| Early 2024 | **Auto-created unified spaces for teams** (space templates + automations) | Templates create Drive folders, docs, Slack channels and task lists in one click; Safari extension "planned" | [Computerworld 2024-04](https://www.computerworld.com/article/2091680/how-workona-can-transform-your-team-collaboration.html) |
| 2024-06-18 | Tab Suspender (Chrome) **v3.1.0** | Latest suspender build | [CWS-TS](https://chromewebstore.google.com/detail/tab-suspender-by-workona/kkahjkjjcepelnnikconblkonolboiok) |
| 2024-09 | Edge build last updated | — | [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager) |
| 2025-05-30 | Firefox **v3.1.34** (latest Firefox build) | — | [AMO](https://addons.mozilla.org/en-US/firefox/addon/workona/versions/) |
| 2026-09 | Users report Workona stopped working or "not installed" even after reinstall | Regression report | [TT](https://tooltivity.com/extensions/compare/marvellous-suspender-vs-workona-tab-manager) |
| 2026-10-09 | Chrome **v3.1.35** (latest; 94.28 KiB; ~100K users; 4.2★ from 3.8K ratings) | No public notes | [CWS-TM](https://chromewebstore.google.com/detail/tab-manager-by-workona/ailcmbgekjpnablpdkmaaccecekgdhlh) |

**Takeaways:**
- Workona's tab-manager core has been largely **frozen since the 3.x rewrite (2023)**, judging by version numbers and the absence of feature news. Product investment has gone into team, template and automation features.
- Safari has been "planned" since 2020 and is still not shipped ([H-EX](https://workona.com/help/extensions/)).

---

## 7. Explicitly Out-of-Scope Workona Features

Brief definitions so Tabla's planner can leave these out and keep the UI clean.

| Feature | What it is in Workona | Source | Clutter it adds that Tabla avoids |
|---|---|---|---|
| **Automations / Space template automations** | On space creation, auto-create or look up Drive folders, Docs/Sheets/Slides, Slack channels, Asana/Trello lists using `{{Property}}` placeholders; dedupes by name and location | [Automations](https://workona.com/help/space-template-automations/) | Template builder UI, property placeholders, OAuth to many apps |
| **Space Templates** | Premium; prebuilt space with resources, notes, tasks and property fields; picked from a dropdown on "New space"; `Templates` entry at the bottom of the sidebar | [Space Templates](https://workona.com/help/space-templates/), [H-SP](https://workona.com/help/spaces/) | A template dropdown in the create flow; sidebar footer item |
| **Auto-create app content / Auto-create spaces** | Fill fields and app objects are created; CRM events or Zapier (6,000+ apps) create spaces | [PROD](https://workona.com/product/) | Integrations settings pages |
| **Doc templates** | Create Google Docs, Sheets and Slides from Drive templates, named and filed correctly | [Doc Templates](https://workona.com/help/doc-templates/) | "Create docs & more" buttons per section |
| **Notes** | Rich notes view per space, shared with collaborators | [Tasks & Notes](https://workona.com/help/workona-tasks-notes/) | Extra view tab in the space header |
| **Tasks / My Tasks / Tasks extension** | Per-space tasks (shared plus private), My Tasks across spaces, extension badge counting tasks tied to the current tab, auto-attach tab | [My Tasks](https://workona.com/help/my-tasks/), [H-EX](https://workona.com/help/extensions/) | View tab, sidebar "My Tasks" entry, second extension |
| **Chat (Slack)** | Embed Slack channels and DMs in a space; send tabs or resources to Slack | [H-HOW](https://workona.com/help/how-to-use-workona/), [Integrations](https://workona.com/integrations/) | `Send` buttons on every row (`C` key) |
| **Docs (Drive embed)** | Embed a Drive folder in a space; prompts to share resources with collaborators | [H-HOW](https://workona.com/help/how-to-use-workona/) | Drive OAuth; Drive results in search |
| **Teams / Clients / Organizations** | Shared spaces (viewer/editor), team sections, team templates, real-time presence, SSO/SCIM, admin data ownership; "Client teams" marketing | [Teams](https://workona.com/help/teams/), [Organizations](https://workona.com/help/organizations/), [Client teams](https://workona.com/client-teams/), [PRICE](https://workona.com/pricing/) | `Share` button, presence avatars, team sections in sidebar |
| **Connected apps / plugins** | Google Drive, Slack, Asana, ClickUp, Monday.com, Trello, Zapier; search filters per app; `new …` creation commands | [H-HOW](https://workona.com/help/how-to-use-workona/), [H-SE](https://workona.com/help/search/) | App filter icons under search; "create" results |
| **Properties** | Custom Text/Date/Single-select fields in the space header | [Properties](https://workona.com/help/properties/) | Header fields; `⋮` → Add property field |
| **Split view** | Two space views side by side | [H-SP](https://workona.com/help/spaces/) | Only useful once Notes and Tasks exist; skip |

**Rule of thumb for Tabla's UI:** a space has **Tabs** (live session) and **Saved** (resources in sections), plus **History** (snapshots) behind a menu. Nothing else. No view switcher is needed beyond those two panes.

---

## Gaps to verify hands-on (not answerable from public docs)

1. Space colour and icon support in the current UI, and whether open spaces sort or group at the top of the sidebar.
2. Exact idle-time options for auto-suspend, and whether pinned tabs are exempt.
3. Free-tier session-backup retention, and whether delete has an undo or trash.
4. Default key bindings for Opt+W and the Tasks commands. Chrome caps suggested keys at 4, so check which ones come pre-bound.
5. Audible-tab behaviour when its space is switched away (does it stay playing in the hidden window?).
6. Export JSON schema: worth capturing a real export to build a Tabla importer.

## Research notes

- Tools: Exa search and fetch only. No treg calls. Exa usage cost about $0.10–0.15 in total.
- No official Workona changelog exists. Section 6 is rebuilt from secondary sources and store listings.
