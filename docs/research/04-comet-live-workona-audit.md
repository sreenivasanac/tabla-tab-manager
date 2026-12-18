# 04 · Workona audit: live Comet check (Part A) and export schema (Part B)

Date: 2026-12-17 · Workona extension version observed: 3.1.35 (Manifest V3)

Privacy note: this file has no personal data in it. Every number below is an aggregate computed by a read-only stdlib Python script that printed only counts, types, key names, enum tokens and URL *schemes*. No titles, URLs, hostnames, Space names, user fields or note text were printed or recorded. All examples are synthetic.

---

## Part A: live read-only inspection in Comet

### Status: not possible in this session (blocked)

| Check | Result |
|---|---|
| `mcp__claude-in-chrome__*` tools (the route into Comet) | **Not available.** A tool search for `claude-in-chrome` returned no tools: the extension bridge isn't exposed to this delegated session. |
| Comet running | Yes (the process was visible). |
| T3 preview browser | Not used. It's a separate, signed-out browser that can't see the owner's Comet windows or their Workona session. Opening Workona there would mean signing in, which is not read-only. |
| Computer-use / screenshots | Not attempted. No screenshots were taken, so `.research-local/comet/` is empty. |

So nothing was clicked, opened, closed or changed in Comet. Sections A1–A5 (sidebar, workspace view, Universal Search, Settings, Backup history) still **need a live pass** in a session where `claude-in-chrome` is connected. The checklist at the end of Part A lists what that pass should record.

### What could be observed read-only: the installed extension's files

I read the installed extension's `manifest.json` and grepped its code for API usage (from `~/Library/Application Support/Comet/<profile>/Extensions/ailcmbgekjpnablpdkmaaccecekgdhlh/3.1.35_0/`). The extension is installed in both Comet profiles. Nothing was executed, and the extension's storage (which holds personal data) was not opened.

**Architecture finding:** the extension is thin. It ships only `background.js` (~138 KB), a 640-byte `popup.html` that hosts an iframe (350×172), and a permissions page. **The sidebar, the workspace view, search and settings all come from the hosted web app at `workona.com`**, not from extension pages. That fits the friction people report (network-bound UI, slow cold loads with hundreds of Spaces). It is also the opening for Tabla: a local-first UI that renders from IndexedDB with no network round-trip.

**Keyboard shortcuts** (manifest `commands`, the defaults Workona ships):

| Command | Description (verbatim) | Default key |
|---|---|---|
| `_execute_action` | Save current tab to space | Alt+D (Windows: Alt+T) |
| `manager` | Switch space | Alt+A |
| `switch` | Universal search | Alt+S |
| `new` | New space or doc | Alt+N |
| `search` | Open Workona | none |
| `close` | Close space | none |

**Permissions:** `tabs`, `history`, `contextMenus`, `storage`, `unlimitedStorage`. Optional: `tabGroups`, `system.memory`. `minimum_chrome_version` is 102.

**Code signals** (counts of API mentions in `background.js`):

- Tab suspension uses **Chrome's native discard**: `tabs.discard` ×2, `autoDiscardable` ×8. There is no custom "suspended page" URL, which is why the export has no `chrome-extension://…/suspended.html` URLs (see B3).
- `pinned` ×45: pinned state is tracked live but **not exported** (B1).
- `tabGroups.` ×3: there's optional Chrome tab-group integration, but tab groups are **not exported**.
- `chrome.history` ×6: history is used for suggestions and search.
- `windows.create` ×3: opening a Space opens a window.
- No `sidePanel` usage. Workona's UI lives in a tab or popup, not in Chrome's side panel. Tabla can stand apart by using the native side panel.
- Context menu entries on the toolbar icon: "Help center", "Email support", "Give feedback", "Remove from Chrome".

### Inferred real-world friction (from the export's shape; still needs live confirmation)

- **Scale:** 20 groups / 276 active Spaces / 5,209 tabs, plus 332 archived Spaces / 1,520 tabs. The largest group holds 73 Spaces. A flat sidebar list at this size needs virtualization, type-to-filter and keyboard navigation.
- **Duplicate pressure:** 189 exact duplicate tabs inside Spaces across 99 Spaces (A busy Space holds the same URL up to 4 times). One URL is open as a tab in **79 Spaces**. Tabla should show "already open in N spaces" and offer one-click dedupe.
- **Resources are barely used** (268/276 active Spaces have zero) while open tabs dominate (median 15 per Space). People are "saving" by leaving tabs open. A cheap resource or snapshot model plus native discard is Tabla's main memory win.
- **Archive as a graveyard:** 158 of the 332 archived Spaces are fully empty (0 tabs, 0 resources).

### Checklist for the live pass (when `claude-in-chrome` is available)

Read-only throughout: no clicks that change state, and screenshots go only to `.research-local/comet/`.
1. Sidebar: the Open block at the top, group headers, collapse state, color dots, link counts, search box, and scroll performance with 276 Spaces.
2. Workspace view: the Open Tabs list (pinned, active, discarded indicator, audio), hover actions, the right-click menu (open it, read it, press Escape), and Resource section headers, collapse and Open all.
3. Universal Search (Alt+S): layout, result groups, filters, arrow-key navigation, Esc.
4. Settings: every category and toggle label, read only.
5. Backup or restore history: how snapshots are listed, their timestamp format, and selective vs full restore. Read the list only.
6. Time a cold sidebar open and a Space switch (ms).

---

## Part B: export schema and edge-case audit

Input: a Workona "Export data" file, named `userData-<userId>-<exportEpochMs>.json` (1.74 MB). Top-level keys, in order: `User`, `Workspaces`, `Archived Workspaces`, `My Tasks`.

### B1. Schema

Field types were checked against **every** element, not a sample. "Always present" means present on 100% of objects of that kind.

```
Root {
  User:                 User
  Workspaces:           SpaceGroup[]        // ACTIVE spaces, grouped (20 groups observed)
  "Archived Workspaces": ArchivedSpace[]    // FLAT list, no groups (332 observed)
  "My Tasks":           { [bucket: "Today" | "Soon" | …]: TaskItem[] }   // buckets observed: Today, Soon
}

User {                       // PII: never import, never log
  id: string; email: string; firstName: string; lastName: string; domain: string;
  avatar: string (URL); uploadedAvatar: null;
  createdAt: int; updatedAt: int; lastActive: int      // epoch MILLISECONDS (13 digits)
}

SpaceGroup { title: string (non-empty, unique); workspaces: ActiveSpace[] (len ≥ 1 observed, 2..73) }

ActiveSpace {
  title: string; color: ColorToken;            // color ALWAYS present on active
  tabs: Tab[];                                  // open tabs (order = export order)
  resources: ResourceSection[];                 // exactly 1 section, titled "Resources"
  notes: NotesContainer[];                      // exactly 1 container, titled "Notes"
  tasks: TaskContainer[]                        // 0 or 1 container, titled "Tasks"
}

ArchivedSpace = ActiveSpace without `color`; and resources/notes may be [] (1 of 332)

Tab              { title: string; url: string }          // ONLY these two keys
ResourceSection  { title: "Resources"; resources: Resource[] }
Resource         { title: string; url: string }
NotesContainer   { title: "Notes"; notes: NoteItem[] }   // 0–2 items
NoteItem         { title: "" (always empty); description: null; attachments: [] }
TaskContainer    { title: "Tasks"; tasks: TaskItem[] }
TaskItem         { title: string; description: string | null; attachments: Attachment[] }
Attachment       { title: string; url: string }
```

What the export **leaves out**. Tabla's importer can't recover these, so it must not pretend to:

- **No IDs and no timestamps** on Spaces, tabs or resources. Only `User` has times. Use import time as `createdAt`, and keep array order as `order`.
- **No pinned, active, discarded, audio or tab-group state** on tabs.
- **No resource section names.** Every Space flattens to one section titled `"Resources"`, so any custom sections made in Workona are lost.
- **No note bodies.** Every `NoteItem` is a placeholder (empty title, `description: null`, no attachments). Notes can't be migrated from this export.
- **No favicons and no window mapping.**

JSON Schema (draft 2020-12) for validating imports:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "tabla/workona-export.schema.json",
  "type": "object",
  "required": ["Workspaces"],
  "properties": {
    "User": { "type": "object" },
    "Workspaces": { "type": "array", "items": { "$ref": "#/$defs/group" } },
    "Archived Workspaces": { "type": "array", "items": { "$ref": "#/$defs/space" } },
    "My Tasks": { "type": "object", "additionalProperties": { "type": "array", "items": { "$ref": "#/$defs/taskItem" } } }
  },
  "$defs": {
    "link": { "type": "object", "required": ["url"], "properties": { "title": { "type": "string" }, "url": { "type": "string" } } },
    "group": { "type": "object", "required": ["title", "workspaces"], "properties": { "title": { "type": "string" }, "workspaces": { "type": "array", "items": { "$ref": "#/$defs/space" } } } },
    "space": {
      "type": "object", "required": ["title", "tabs"],
      "properties": {
        "title": { "type": "string" },
        "color": { "type": "string" },
        "tabs": { "type": "array", "items": { "$ref": "#/$defs/link" } },
        "resources": { "type": "array", "items": { "type": "object", "properties": { "title": { "type": "string" }, "resources": { "type": "array", "items": { "$ref": "#/$defs/link" } } } } },
        "notes": { "type": "array" },
        "tasks": { "type": "array", "items": { "type": "object", "properties": { "title": { "type": "string" }, "tasks": { "type": "array", "items": { "$ref": "#/$defs/taskItem" } } } } }
      }
    },
    "taskItem": { "type": "object", "properties": { "title": { "type": "string" }, "description": { "type": ["string", "null"] }, "attachments": { "type": "array", "items": { "$ref": "#/$defs/link" } } } }
  }
}
```

The schema is deliberately lenient: it doesn't forbid extra keys, and only `url` is required on links. That way a future Workona version that adds fields still imports.

### B2. Colors (active Spaces)

| Token | Count |
|---|---|
| `red` | 125 |
| `purple` | 40 |
| `orange` | 34 |
| `green` | 22 |
| `magenta` | 22 |
| `teal` | 18 |
| `blue` | 15 |

That makes 7 distinct tokens across 276 Spaces, with 0 null and 0 missing. Archived Spaces have **no `color` key**. Workona's own palette may have tokens that weren't seen here (such as gray or yellow), so map unknown tokens to a neutral default instead of failing.

### B3. Edge cases the importer must handle

**Sizes and counts**

| | Active | Archived |
|---|---|---|
| Spaces | 276 (in 20 groups) | 332 (flat) |
| Tabs total | 5,209 | 1,520 |
| Tabs per Space, min / p50 / p90 / p99 / max | 0 / 15 / 41 / 64 / 78 | 0 / 1 / 15 / 36 / 57 |
| Spaces with 0 tabs | 1 | 160 |
| Resources total | 100 | 522 |
| Resources per Space, p99 / max | 11 / 38 | 17 / **347** |
| Spaces with 0 resources | 268 | 303 |
| Spaces with 0 tabs **and** 0 resources | 1 | **158** |
| Task containers / task items | 52 / 1 | 132 / 0 |
| My Tasks (global) | 6 items in 2 buckets, 7 attachments | none |

**Titles**

- Empty Space, group, tab or resource titles: **0**. Every `NoteItem.title` is empty (by design).
- Whitespace-padded titles and titles with control characters or newlines: 0. Trim anyway.
- Non-ASCII tab titles: 978 active and 115 archived. Emoji titles: 180 active. RTL: 0. Treat titles as Unicode strings, and test with emoji and CJK.
- Longest titles: 373 characters (active tab) and 503 (archived tab). Truncate in the UI, never in storage.
- Duplicate Space titles (case-insensitive) within active: 3 extra copies; within archived: 6. Six titles appear in both active and archived. **Names aren't unique, so never key on the title.**
- 280 archived resources have `title == url` (the page had no title when saved). Show a domain-derived label for these.

**URL schemes** (counts only)

| Scheme | Active tabs | Active resources | Archived tabs | Archived resources |
|---|---|---|---|---|
| `https` | 5,185 | 100 | 1,505 | 519 |
| `http` | 14 | 0 | 11 | 2 |
| `file` | 8 | 0 | 3 | 0 |
| `chrome` | 2 (extensions, bookmarks) | 0 | 1 (history) | 1 (newtab) |
| `chrome-extension`, `comet`, `about`, `data`, `javascript`, `blob` | 0 | 0 | 0 | 0 |

- **No Workona suspended URLs.** Workona uses native `tabs.discard`, so the export holds real URLs.
- `localhost`/`127.0.0.1` URLs: 11 active and 7 archived. Plus 1 bare IPv4 and 0 punycode or IDN hosts.
- 1 active tab points at the Workona host itself (most likely the Workona app tab). **Drop `workona.com` app URLs on import.**
- One URL is exactly 2,048 characters; the longest archived URL is 1,306. URLs with `#fragment`: 295 active tabs. URLs with a query string: 1,219 active tabs.
- Importer rules:
  - Keep `http` and `https`.
  - Keep `file://`, but flag it: an extension can open it only if the user grants file access.
  - Map `chrome://` to the running browser's internal scheme only if it exists. Otherwise skip it and report it in the summary. Extensions can't open `chrome://` pages in some contexts, Comet included.
  - Reject `javascript:` and `data:` even though there were none here.
  - Accept unknown schemes as inert links.
- Empty or whitespace URLs: 0. Still validate with `new URL()` and skip with a count.

**Duplicates** (exact match, then normalized: lower-case host, drop `www.`, treat http as https, drop `#fragment` and the trailing `/`)

| | Exact | Normalized |
|---|---|---|
| Duplicate tabs within the same active Space | 189 extra, in 99 Spaces (max 4 copies) | 209 extra, in 104 Spaces |
| Duplicate resources within the same active Space | 21 | 21 |
| URL both an open tab and a resource in the same active Space | 35 | 35 |
| Distinct URLs, active (tabs + resources) | 4,764 of 5,309 | 4,709 of 5,309 |
| URLs present in more than one active Space | 138 (one URL in **80** Spaces) | 143 (one in **109**) |
| Duplicate tabs within the same archived Space | 60 in 34 Spaces | 72 in 39 Spaces |
| Tab and resource in the same archived Space | 103 | 105 |
| Distinct URLs shared between active and archived | 40 | 41 |

Policy for the importer: **keep duplicates on import** (they're the user's data, and dropping them silently loses intent). Store a `normalizedUrl` index, then offer a "Clean up N duplicates" action after import. Never dedupe across Spaces by default.

**Notes and tasks**

- Notes have no content in the export, so **skip them** (don't create 600 empty notes). Record `notesSkipped: n` in the import report.
- Tasks: 1 active task item, 0 archived items, and 6 global "My Tasks" items. Import them only if Tabla has tasks. Otherwise keep the raw JSON in one hidden `importArchive` blob per import (not per Space) and say so in the report. Task `attachments` are `{title,url}` and can become resources of a "Tasks (imported)" Space if wanted.

**Active vs archived**

- Active is grouped (`Workspaces[].workspaces[]`) and archived is flat. Archived has no `color`. 1 archived Space has `resources: []` and `notes: []` instead of one empty section.
- Recommended mapping:
  - Archived Spaces → Tabla Spaces with `archived: true`, color `null` (neutral).
  - 158 fully empty archived Spaces → skip by default, with an "Include empty archived spaces" toggle.

**`User`:** never import, store or log it. The filename contains the Workona user ID, so the importer must not echo the filename into logs or analytics.

### B4. Synthetic test fixture

Copy to `tests/fixtures/workona-export.synthetic.json`. It covers: grouped active Spaces with a color, an unknown color token, a flat archived Space with no color, an archived Space with empty `resources`/`notes`, an empty Space, duplicates within a Space, a URL that is both a tab and a resource, a URL across Spaces, a URL across active and archived, `title == url`, `http`, `file`, `chrome`, `localhost`, a Workona app URL, a fragment-only duplicate, emoji and CJK titles, a long title, duplicate Space names, a placeholder note, tasks with attachments, and a User block made of fakes.

```json
{
  "User": {
    "uploadedAvatar": null,
    "firstName": "Test",
    "domain": "example.com",
    "lastName": "User",
    "id": "TESTUSERID000000000000000001",
    "updatedAt": 1700000000000,
    "createdAt": 1600000000000,
    "email": "test.user@example.com",
    "avatar": "https://example.com/avatar.png",
    "lastActive": 1700000500000
  },
  "Workspaces": [
    {
      "title": "Work",
      "workspaces": [
        {
          "title": "Project Alpha",
          "color": "red",
          "tabs": [
            { "title": "Alpha spec", "url": "https://example.com/alpha/spec" },
            { "title": "Alpha spec", "url": "https://example.com/alpha/spec" },
            { "title": "Alpha spec (section)", "url": "https://example.com/alpha/spec#section-2" },
            { "title": "Shared dashboard", "url": "https://dashboard.example.org/home" },
            { "title": "Local dev server", "url": "http://localhost:3000/" },
            { "title": "Workona", "url": "https://workona.com/0/" },
            { "title": "🚀 Launch checklist — 発売リスト", "url": "https://example.net/launch?step=1" }
          ],
          "resources": [
            {
              "title": "Resources",
              "resources": [
                { "title": "Alpha spec", "url": "https://example.com/alpha/spec" },
                { "title": "Design board", "url": "https://design.example.com/board/42" }
              ]
            }
          ],
          "notes": [{ "title": "Notes", "notes": [{ "title": "", "description": null, "attachments": [] }] }],
          "tasks": [
            {
              "title": "Tasks",
              "tasks": [{ "title": "Review spec", "description": null, "attachments": [] }]
            }
          ]
        },
        {
          "title": "Project Beta",
          "color": "teal",
          "tabs": [
            { "title": "Shared dashboard", "url": "https://www.dashboard.example.org/home/" },
            { "title": "Old intranet page", "url": "http://intranet.example.com/page" },
            { "title": "Local PDF", "url": "file:///Users/test/Documents/example.pdf" }
          ],
          "resources": [{ "title": "Resources", "resources": [] }],
          "notes": [{ "title": "Notes", "notes": [{ "title": "", "description": null, "attachments": [] }] }],
          "tasks": []
        }
      ]
    },
    {
      "title": "Personal",
      "workspaces": [
        {
          "title": "Empty Space",
          "color": "purple",
          "tabs": [],
          "resources": [{ "title": "Resources", "resources": [] }],
          "notes": [{ "title": "Notes", "notes": [] }],
          "tasks": []
        },
        {
          "title": "Project Alpha",
          "color": "chartreuse",
          "tabs": [
            { "title": "Extensions", "url": "chrome://extensions/" },
            {
              "title": "A very long page title that keeps going and going to test truncation in list rows, tooltips, search results and exported files without ever being cut in storage",
              "url": "https://example.com/long"
            }
          ],
          "resources": [{ "title": "Resources", "resources": [] }],
          "notes": [{ "title": "Notes", "notes": [{ "title": "", "description": null, "attachments": [] }] }],
          "tasks": []
        }
      ]
    }
  ],
  "Archived Workspaces": [
    {
      "title": "Old Research",
      "tabs": [
        { "title": "Shared dashboard", "url": "https://dashboard.example.org/home" },
        { "title": "History", "url": "chrome://history/" }
      ],
      "resources": [
        {
          "title": "Resources",
          "resources": [
            { "title": "https://example.org/paper.pdf", "url": "https://example.org/paper.pdf" },
            { "title": "New Tab", "url": "chrome://newtab/" }
          ]
        }
      ],
      "notes": [{ "title": "Notes", "notes": [{ "title": "", "description": null, "attachments": [] }] }],
      "tasks": [{ "title": "Tasks", "tasks": [] }]
    },
    {
      "title": "Abandoned",
      "tabs": [],
      "resources": [],
      "notes": [],
      "tasks": []
    }
  ],
  "My Tasks": {
    "Today": [
      {
        "title": "Book flights",
        "description": null,
        "attachments": [{ "title": "Airline", "url": "https://airline.example.com/book" }]
      }
    ],
    "Soon": [{ "title": "Renew license", "description": "Synthetic description", "attachments": [] }]
  }
}
```

Expected import result with the defaults (keep duplicates, skip empty archived Spaces, skip notes, drop Workona app URLs):

- Groups: 2. Active Spaces: 4. Two of them are named "Project Alpha" and must stay separate Spaces.
- Archived Spaces: 1 imported, 1 skipped as empty.
- Tabs: 11 active (after dropping 1 Workona URL) and 2 archived.
- Resources: 4.
- `chartreuse` becomes the neutral color.
- Warnings: `file://` ×1 (needs file access), `chrome://` ×3.
- Duplicate cleanup offer:
  - exact, within a Space: 1;
  - normalized, within a Space: 2 (adds the `#fragment` copy);
  - tab-and-resource overlap in Project Alpha: 1.
- `notesSkipped`: 4 (placeholder items).
- Task items: 2 in Spaces (1 active + 0 archived), plus 2 in My Tasks.
- `User` is ignored.

---

## What this means for Tabla (short)

1. **Importer:** be lenient on the schema, preserve order, keep duplicates and offer cleanup, keep archived Spaces as archived, skip notes, never touch `User`, and end with a clear report (imported, skipped and why).
2. **Performance target:** 276 Spaces, 5.2k tabs and 7.3k URLs in total is the real-world size to test against. Sidebar render, search and Space switching should be local and virtualized.
3. **Things Workona doesn't export that Tabla should:** section names, pinned state, tab groups, timestamps, stable IDs, note bodies and favicons. That makes Tabla's own export lossless, a trust feature worth stating.
4. **Still open:** the live UI pass (A1–A6) needs a session with `claude-in-chrome` connected to Comet.

### Live Comet Pass Results

**Status (2026-12-17): partial. Signed in and reachable, but cut short because Workona takes the agent's tab.**

What happened:
- `tabs_context_mcp(createIfEmpty: true)` created an agent tab group with one tab. Loading `https://workona.com/0/` worked, but within about 1–2 s the tab **left the agent's tab group**, and the extension reported "tab group no longer exists". A second try, loading `/0/settings/tabs` straight away, behaved the same way. The read and one screenshot went through before the tab was pulled out.
- Most likely cause: Workona's background script claims any `workona.com` app tab and moves or regroups it into its own window or tab arrangement. That fits `windows.create` and `tabGroups.` in `background.js`. After that the agent can't act on the tab, and it **can't close it** either: `tabs_close_mcp` only works on tabs inside its own group.
- The pass stopped after two tries, as the "don't loop" rule requires. Nothing was clicked inside Workona. No toggle, Space, tab or resource was changed.
- Screenshots: none saved. The one capture was in-memory only, and the tab was gone before a save-to-disk capture could be taken.
- **Cleanup still needed (by the owner):** up to two orphaned `Workona` tabs (one at `/0/`, one at `/0/settings/tabs/`) may now sit in the Comet window Workona moved them into. Close them by hand.

| Step | Result |
|---|---|
| A1 Sidebar | **Partly observed.** Dark theme. Top-left logo and avatar. A centered top bar holds a search field ("Search across spaces & apps") and a **CREATE** button. The left sidebar has a "Spaces" header with a `+` button, then a **flat, single-column list of Space names**: no color dots, counts or group headers were visible at this zoom on the Settings route, and the list runs past the fold. Rendered almost instantly once the page loaded (well under 1 s, judged by eye). No scroll test was possible. |
| A2 Workspace Open Tabs cues, menus, Resources | Not observed (tab was taken before a Space could be opened). |
| A3 Universal Search (Alt+S) | Not observed. Only the static search field in the top bar was seen. |
| A4 Settings | **Partly observed.** Settings opens as a **centered modal over the app**, not as a full page. Left nav: `Account`; `Chrome` (expandable) with `Chrome extensions`, `Tab management`, `Tab suspension`, `Mobile apps`; then `Apps`, `Spaces`, `Templates`; version string at the bottom. The `Tab management` pane has the title "Tab Management", a one-line description (enable tab management to organize tabs by Space, restore tabs if Chrome crashes, sync tabs across devices), a banner "How does tab management work? Watch the video", and, because this tab wasn't inside a Space, **an illustrated empty state "Open a space to get started" in place of any toggles**, plus a **DONE** button. So tab-management toggles only show from a Workona window that has a Space open. Toggle labels were not captured; `/settings/suspension` and `/settings/shortcuts` were not reached. |
| A5 Backup/Restore history | Not observed. |
| A6 Scale latency and friction | One data point: the app shell and the full Space list painted in about 1 s on a warm load. Workona **won't let its web app run as an ordinary tab**: it takes the tab away, which in itself matters for an automation or companion tool. |

**Takeaways for Tabla:**
- Settings as a modal over the live sidebar keeps context. Worth copying.
- Settings that hide behind "Open a space to get started" are confusing. Tabla's settings should always be reachable and not depend on context.
- The flat, long Space list with no visible grouping or counts on this route backs the virtualized, filterable sidebar target in Part B.

**To finish A2–A6:** run them by hand or with screen-level computer use inside a Workona-managed window. Or temporarily pause the Workona extension in a **separate test profile** (not the main one) so the agent can keep its tab.
