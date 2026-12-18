# 03 — Workona videos: transcripts + keyframes

Research for Tabla - Tab Manager. Sources: Workona's own YouTube channel and training page, Workona's CDN explainer video, and recent third-party walkthroughs that show the **current (Dec 2025 / Jan 2026) UI**. Captions came from yt-dlp and keyframes from ffmpeg (1 frame/4 s plus scene-change frames at `gt(scene,0.25)`). I then inspected the frames by eye and cropped some at 2–4× zoom. Paid tools used: none ($0).

- Videos, captions, metadata: `~/Documents/videos/workona-<slug>/` (`metadata.json`, `transcript.*.vtt`, `transcript.txt` with `[m:ss]` stamps, `video.mp4`)
- Keyframes (gitignored, local only): `.research-local/frames/<slug>/` with `t-NNN.png` (frame N ≈ (N−1)×4 s), `s-NNN.png` (scene cuts), `sheet-NN.png` (2×3 contact sheets, 24 s each) and `z-*.png` (zoomed crops)

**Two UI generations.** The official videos (2022) show the older "Workspaces" UI: an *Open workspaces* / *All workspaces* sidebar and Tabs, Resources, Notes and Tasks as separate sub-pages. The SkillFlow Tech videos (recorded 29–30 Dec 2025) show the current "Spaces" UI: one *Spaces* list, Tabs and Resources side by side in a two-column layout, a Chat tab, `CREATE` button, ⚡ paid-feature badges. Where they differ, both are noted below.

---

## 1. Catalog and triage

### 1.1 Everything discovered

**@Workona channel** (`/videos` = 13, `/shorts` = 0, 1 playlist "New to Workona? Get started with Workona 101" = the 6 training videos). `workona.com/training/videos/` embeds exactly those 6 YouTube IDs; no Vimeo/Wistia/Loom. The Chrome Web Store / AMO link `workona.com/videos/tab-manager` redirects to a CDN MP4 (`cdn.workona.com/assets/files/Workona+Tab+Management+Explainer+Video.mp4`, 71 s), the same animation as `PtRLhx4TkVg`. An Exa hit for "Workona Tab Manager explained in 60 seconds" (`6iDSWjzr9WE`) is no longer public.

| ID | Title | Len | Date | Verdict |
|---|---|---|---|---|
| rmxvamSurrY | Get started with the Workona Tab Manager | 2:30 | 2022-03-22 | **Selected** |
| 2hoHoGsxKdI | How to get organized with workspaces | 2:57 | 2022-03-11 | **Selected** |
| 9HErA5QFI8s | Speed up your browser with tab suspension | 0:55 | 2022-03-11 | **Selected** |
| CB_JXhCd1_s | How to find docs with Universal Search | 2:17 | 2022-05-12 | **Selected** |
| PtRLhx4TkVg | Best Chrome extension for tabs: Workona Tab Manager | 1:11 | 2022-02-01 | **Selected** (animated explainer) |
| PEWCuwPpnQA | What is Workona? How to use Workona in 90 seconds | 1:34 | 2021-10-29 | Selected (transcript only; marketing) |
| a95-U6DnaMg | Workona - How to find and create | 1:21 | 2019-12-12 | Selected (search history: ⌥F era) |
| iO27jzFCuo0 | Meet Workona | 1:15 | 2018-08-08 | Selected (transcript only; origin positioning) |
| GtWiFCc_ZlM | How to collaborate with shared workspaces | 1:28 | — | Skipped: team sharing |
| F99komhrEdo | Manage your tasks in the browser | 2:14 | — | Skipped: Tasks |
| jlDXlrugDXo | Workona App for iPhone | 0:33 | — | Skipped: mobile |
| MV7zQDhobIY | Workona App for Zoom | 1:14 | — | Skipped: Connected apps |
| W3U04t5jam8 | 97th Floor — Workona Case Study | 1:43 | — | Skipped: enterprise marketing |

**Third-party, current UI.** The channel has nothing newer than 2022, so I added these. SkillFlow Tech published a series of 1–3 min how-tos on a real Free account on Windows Chrome. MacAutomationTips is a 2021 review.

| ID | Title | Len | Date | Verdict |
|---|---|---|---|---|
| W_1VDVlqTqk | How to Restore Closed Tabs on Workona | 1:35 | 2026-01-01 | **Selected** |
| CnjpvxdaNsQ | How to Close Duplicate Tabs on Workona | 1:07 | 2026-01-03 | **Selected** |
| EBM5NJEcUog | How to Move Tabs to Another Space | 1:26 | 2026-01-02 | **Selected** |
| yO88CuJlviM | How to Export Spaces on Workona | 1:19 | 2026-01-03 | **Selected** |
| cJgbG6hu2t8 | How to Add Spaces to Sections | 1:43 | 2026-01-02 | **Selected** |
| 8aTIWQS-VQA | How to Open Space in New Window | 1:07 | 2026-01-03 | **Selected** |
| wGMfQGqKEg8 | How to Auto Suspend Inactive Tabs | 2:26 | 2026-01-04 | **Selected** |
| awmNM2kkDY0 | How to Save Tabs to Space | 1:17 | 2026-01-01 | **Selected** |
| m_g2NKhmDCY | Workona: Manage Webpages and Projects (MacAutomationTips) | 10:35 | 2021-06-09 | **Selected** |
| (others in series) | Create space / team / notes / task / Google Doc / connect Drive / delete / archive / remove tab / install / uninstall | — | 2026-01 | Skipped: overlap or team/docs |
| 5iGQXhyqALQ, rE8c6DuPzWg, Jy9kAvT9IaU, gM8vhlfoWlQ | Assorted reviews | 2–10 min | — | Skipped: redundant |
| fLvZeTLBDKE, ceeY8bV2J5M, OIKbTsFGck0 | "Workona alternative" videos (SpaceTabs, Roost, Sendwin) | — | — | Out of scope here; useful for the competitor doc |

**Not covered by any video:** Space Groups as a separate concept (Workona's equivalent is *sections*), Chrome **Side Panel**, the **New Tab** extension, a dedicated **Shortcuts modal**, the Tab Suspender extension popup, import. Those parts of the doc rely on help-centre text and say so.

### 1.2 Video index with key timestamps

| Slug | Video | Key timestamps (m:ss) |
|---|---|---|
| tab-manager-get-started | [rmxvamSurrY](https://www.youtube.com/watch?v=rmxvamSurrY) 2:30 | 0:00 "Unsaved" window, Tabs list · 0:20 multiselect + drag to **DROP HERE TO CREATE A NEW WORKSPACE** · 0:24 create dialog (name + template + people) · 0:40 space switch swaps tabs · 0:56 macOS "7 hidden tabs - Workona" window · 1:00 cloud ✓ / "Autosaving tabs" tooltip · 1:08 sidebar hover "5 open tabs" + ↗ × ⋮ · 1:20 extension popup *Manage tab* · 1:40 *Add resource* modal · 1:52 resource row hover actions, CLOSE ALL · 2:04 resource sections "Key Docs"/"Client Research" |
| organize-with-workspaces | [2hoHoGsxKdI](https://www.youtube.com/watch?v=2hoHoGsxKdI) 2:57 | 0:11 anatomy (tabs/resources/notes/tasks) · 0:47 resources = project bookmark folder · 1:37 resource sources (open tabs, history, Drive, files) · 2:13 one space per project, not "home/work" |
| tab-suspension | [9HErA5QFI8s](https://www.youtube.com/watch?v=9HErA5QFI8s) 0:55 | 0:30 Settings › Tab Management · 0:34 Settings › Tab Suspension (count/time, unsuspend, exclusions) |
| universal-search | [CB_JXhCd1_s](https://www.youtube.com/watch?v=CB_JXhCd1_s) 2:17 | 0:19 ⌥S modal · 0:28 app filter row, "Universal search" tooltip · 0:44 `drive ×` filter chip, Connect Drive empty state, RECENT/SUGGESTED · 1:04 row actions "Go to tab in <space> ↵" / "Open in new tab ⌘↵" · 1:23 bookmark → save/remove resource popover · 1:36 `new` → create-doc list · 1:51 doc templates (`new client`) |
| best-chrome-ext-tabs / tab-mgmt-explainer | [PtRLhx4TkVg](https://www.youtube.com/watch?v=PtRLhx4TkVg) 1:11 | 0:08 space color = pinned-tab letter badge + accent bar · 0:28 suspension memory bars → 0 MB · 0:40 *Previously open* restore with **ON ANY COMPUTER ▾** · 0:52 cross-device sync |
| sf-restore-closed-tabs | [W_1VDVlqTqk](https://www.youtube.com/watch?v=W_1VDVlqTqk) 1:35 | 0:24 sidebar hover tab-list popover "6 tabs" · 0:52 ⟲ history icon → *Previously open* · 1:00 ◀◀ / ▶▶ snapshot stepping ("13 seconds ago" → "1 minute ago") · 1:05 **RESTORE N TABS** + download icon |
| sf-close-duplicate-tabs | [CnjpvxdaNsQ](https://www.youtube.com/watch?v=CnjpvxdaNsQ) 1:07 | 0:24 sidebar popover "9 tabs" · 0:40 row hover → ✕ "Close tab" tooltip · 0:52 Tabs ⋮ menu (full list) → Close duplicate tabs |
| sf-move-tabs-space | [EBM5NJEcUog](https://www.youtube.com/watch?v=EBM5NJEcUog) 1:26 | 0:28 "1 tab selected" bar · 0:36 drag to sidebar ("DROP HERE TO CREATE A NEW SPACE") · 0:48 toast "1 tab moved to My Tabs #2" + UNDO · 0:56 right-click menu · 1:04 Move dialog (space picker, "Move a copy") |
| sf-export-spaces | [yO88CuJlviM](https://www.youtube.com/watch?v=yO88CuJlviM) 1:19 | 0:24 Settings › Account › Export data · 0:36 `/export/mydata/` Text/JSON · 0:48 re-auth dialog · 0:56 "Processing spaces… 66%" → ✓ Download my data |
| sf-sections | [cJgbG6hu2t8](https://www.youtube.com/watch?v=cJgbG6hu2t8) 1:43 | 0:28 sidebar `+` menu (New space / New browsing space / New space template ⚡ / New section) · 0:36 inline "Untitled" section + "+ Add Space to …" · 1:00 drag space into section |
| sf-open-new-window | [8aTIWQS-VQA](https://www.youtube.com/watch?v=8aTIWQS-VQA) 1:07 | 0:28 empty space "Start browsing, or restore previous tabs" · 0:40 space ⋮ context menu (full list) |
| sf-auto-suspend | [wGMfQGqKEg8](https://www.youtube.com/watch?v=wGMfQGqKEg8) 2:26 | 0:28 blue bookmark marker on tab rows · 0:30 "eye-slash" private marker next to "Tabs" · 1:12 Settings › Chrome › Tab suspension (current UI) |
| sf-save-tabs-to-space | [awmNM2kkDY0](https://www.youtube.com/watch?v=awmNM2kkDY0) 1:17 | 0:40 new tab automatically joins current space (autosave) |
| mat-manage-webpages | [m_g2NKhmDCY](https://www.youtube.com/watch?v=m_g2NKhmDCY) 10:35 | 3:40 autosave states "Unsaved tab changes" → "Autosaving tabs" → "All tabs autosaved" · 3:50 row drag handle ⋮⋮ · 4:00 select-all → Save to resources · 4:56 Tabs ⋮ menu walkthrough · 6:00 space menu: Change color (Auto/Green/Teal/Blue/Purple…), Move to section › New section |
| find-and-create / what-is-90s / meet-workona | [a95-U6DnaMg](https://www.youtube.com/watch?v=a95-U6DnaMg), [PEWCuwPpnQA](https://www.youtube.com/watch?v=PEWCuwPpnQA), [iO27jzFCuo0](https://www.youtube.com/watch?v=iO27jzFCuo0) | Positioning only: 2018 "magic browser windows called workspaces… open workspaces from their URL"; 2019 Find & Create on ⌥F, `new` + space |

---

## 2. Findings by UI surface

### 2.1 The host: a pinned "home" tab, not a popup

- Workona's whole UI lives in a **pinned `workona.com/0/<id>/<space-slug>` tab** at the far left of every managed window. Its favicon is a **coloured letter badge of the current space** (W green, P blue, T orange in the explainer at 0:08). Each window carries its own copy.
- A thin **coloured accent bar** runs across the top of the content pane in the space's colour (purple, teal, green, orange). Switching spaces changes it, so each window's colour tells you which space it holds. Colour comes from the space menu: **Auto**, Green, Teal, Blue, Purple and more (mat 6:00).
- Hidden tabs live in a **separate minimized window**. macOS shows it in the Dock as "7 hidden tabs - Workona" (tab-manager 0:56). In settings this is "Hide the previous tabs in a minimized window (recommended)". The trick only works when no one looks at it: the user can see a stray window in the Dock.
- **Tabla takeaway:** the side panel is the better host (no pinned tab, no hidden window). Keep the two cues that do the most work: space colour on a per-window accent, and a badge on the action icon.

### 2.2 Sidebar anatomy

**Old UI (2022):** logo + `+` · *My Tasks* · **OPEN WORKSPACES** header (folder icon) listing only open spaces, active one with a **purple left bar** and a highlighted row, each with ✕ · **ALL WORKSPACES** · user **sections** (CLIENTS, WORKFLOWS, MARKETING…) with collapse chevrons and a people icon on shared spaces · footer: avatar, team icon, ⚙, ?. A 2021 build has a "Find anything" search box at the top of the sidebar and a TEAMS chip.

**Current UI (Dec 2025):** logo + avatar · *Tasks*, *Templates*, *Teams* · **Spaces** header with `+` · flat list of spaces (open ones **bold white**, closed ones dimmer; no separate "open" group) · user sections ("Project #1 Tabs") with a dashed **"+ Add Space to <section>"** drop target · collapsible "Examples" · *Archive* at the bottom.

- **Settings › Tab Management › Sidebar:** "Group open workspaces at the top of the sidebar" (checkbox), so open-first grouping is a user setting.
- **Row hover:** title truncates to "Quarterly Planning · 5 open tabs" (old) or "Office Decoration Ideas – 9 op…" (2021). Three icons appear: **↗ open in additional window**, **✕ close space**, **⋮ menu**.
- **Hovering a space shows its tabs:** a popover titled "**6 tabs**" lists favicon + title with a dimmed ✕ on each row. You can close a tab of a background space without switching to it (sf-restore 0:24, sf-duplicates 0:24).
- **Space ⋮ menu (current):** Open in additional window `Ctrl+Click` · Restore previous tabs… · Share · Add a description · Add property field ⚡ · Save as space template ⚡ · Duplicate · Rename · Change color › · Move to section › (submenu ends with "New section") · Archive ⚡ · Delete. A ⚡ yellow sparkle marks paid features in place.
- **`+` menu:** New space · New browsing space (temporary, unsaved) · New space template ⚡ · New section. A new section appears inline as an editable "Untitled" header with its own `+` and ⋮.
- **Drag targets:** while dragging tabs, the top of the sidebar becomes a dashed blue block reading **"DROP HERE TO CREATE A NEW WORKSPACE/SPACE"** with a download-arrow icon. Dropping on a space row moves the tabs there. Spaces drag into sections.
- **Tabla takeaway:** copy the hover tab-preview popover and the drop-to-create zone; both make good demos. Use an "Open spaces" group with a settings toggle rather than two lists that repeat each other. Show the open-tab count as a quiet suffix on hover, not a permanent badge.

### 2.3 Space header

- Title (truncates "Office Decor…") with a **cloud autosave indicator** beside it. Its states: ☁ outline + "**Unsaved tab changes**" → animated "**Autosaving tabs**" → filled cloud + "**All tabs autosaved**" (mat 3:40; tooltip "Autosaving tabs" in tab-manager 1:00). The older demo shows a cloud with ✓.
- An unsaved window shows "**Unsaved**" in grey as its title and a blue **SAVE** button instead of SHARE. Typing a name saves it. The default "Unsaved" row in the sidebar reads like `chrome.google.com + 11` or `docs.google.com + 10`: first tab's domain + count.
- Right side: 🔗 copy space link, **SHARE**, ⋮, and a grid icon for the split/column toggle. Current UI adds a "Search across spaces & apps" pill and a `CREATE` button. "+ Property field" sits under the title.
- Sub-tabs: Tabs · Resources · Notes · Tasks (· Chat · ⋯ in the current UI), with an underlined active state. The current default is a **two-column page: Tabs on the left, Resources on the right**.
- Floating blue **`+` FAB** bottom-right (old UI).
- **Tabla takeaway:** an autosave indicator with three states builds trust at almost no cost. "Unsaved window → Save as space" is the right path for loose windows. Name fallback: `domain + N`.

### 2.4 Tabs list (open tabs of the space)

- A white card titled **▭ Tabs**. An **eye-slash icon** beside the title says tabs are private and never shared with collaborators. On the right: **⟲ history** (restore) and **⋮**.
- **Row:** checkbox · favicon · title (single line, ellipsis). Rows are dense (~33 px at 1280 w) and show no URL. **Hover** shows a **⋮⋮ drag handle** at the left edge and four icons on the right: **→ Move tab**, **➤ Send/share link**, **🔖 Save as resource**, **✕ Close tab** (tooltip "Close tab"). Clicking a row focuses the real tab.
- **Already-saved marker:** a tab whose URL is also a resource shows a **filled blue bookmark** at the right of the row all the time (sf-auto-suspend 0:28; mat 6:00 after "Save all"). This is the only per-row status cue seen.
- **No visual cue** for suspended, audio, pinned or duplicate tabs anywhere in the list. Duplicates (e.g. two "Workona Tab Manager…" rows) sit next to each other with no marker. **This is a gap Tabla can fill.**
- **Selection mode:** checking any box (or shift-click) swaps the header for "**N tabs selected**" with a select-all checkbox and a toolbar: **MOVE N TABS** (pill button), ⏸ suspend, ➤ send, 🔖 save, ✕ close. Selected rows get a pale-blue fill. Dragging shows a ghost chip "☑ 4 tabs" with a grab cursor. At the bottom of the list sits a dashed target, "**DROP TABS HERE TO MOVE THEM TO AN ADDITIONAL WINDOW**".
- **Tabs ⋮ menu (exact, current UI):** Copy all links · Send all links via email or Slack `C` · — · Sort alphabetically · Sort by domain · — · Select… · Move all tabs · Save all to space · Suspend all tabs · Reload all tabs · — · Close duplicate tabs · Close all tabs.
  - *Close duplicate tabs* is immediate, with no confirmation and no preview. In the demo it closed two exact-URL duplicates at once.
- **Row right-click menu:** Copy link `CTRL+C` · Send link via email or Slack `C` · — · Select… · Move tab `→` · Save to space `D` · Close tab `BACKSPACE`. Single-key accelerators apply to the focused row.
- **Move dialog:** a popover anchored to the row shows the tab's favicon and title, a **Space** dropdown that is a type-ahead combobox ("Type the name of a space", first option "New space", items marked "– open" / "– current"), a **Move a copy** checkbox, CANCEL and a split **MOVE TAB ▾** button.
- **Feedback:** a bottom-left toast, "ⓘ 1 tab moved to My Tabs #2", with **UNDO** and ✕.
- **Empty or loading state:** "Start browsing, or **restore previous tabs**" (link).
- **Tabla takeaway:** copy the row grammar (hover: drag handle plus four actions), the selection toolbar, the ⋮ menu and the row accelerators almost exactly. Then go further: suspended (dimmed favicon or ⏸ glyph), audio 🔊, pinned 📌, and **duplicate markers with a preview before "close duplicates"**.

### 2.5 Resources (saved links)

- A **Resources** card with 🔖 icon, `+` (add), ⋮, and a collapse chevron on hover. Empty state: "Organize important docs & links here." Below sits a dashed "**+ RESOURCE SECTION**" bar, and the current UI adds a "GOOGLE DRIVE FOLDER" link-in tile.
- **Row:** favicon · title · **grey type subtitle** ("Google Doc", "Harvest Project", "Webpage", "Figma File", "Google Drive Folder"). A **blue left bar** marks resources that are open as tabs, and the title then gets a blue "**– open**" suffix. Hover icons: ➤ send · ✎ edit · 🗑 delete · ✕ close tab (when open).
- **Section header hover:** **CLOSE ALL ▾** pill (closes that section's open tabs; the caret suggests Open all as well), `+`, ⋮. Titles edit inline (click "Resources", rename to "Key Docs") with an "Add a description" line under them. Multiple sections stack ("Key Docs", "Client Research").
- **Selection:** "1 resource selected" with ➤ 🗑 ✕.
- **Add resource modal** (`+`): left rail of sources, **Universal Search, Chrome, Google Drive, My Computer, URL**; right pane is search plus a list grouped **TABS** (open tabs, "– open" in blue) then **SUGGESTED** (history), each row with a bookmark toggle.
- **Extension popup "MANAGE TAB"** (toolbar button on any page): favicon, editable title, "Add a description…", **Workspace** dropdown ("Client Rebrand – current"), **Resource Section** dropdown, ☑ "Save resource", CANCEL / **SAVE RESOURCE**. With the checkbox off, the same popup moves the tab instead. Shortcut ⌥D: type a space name, then ↵↵.
- **Tabla takeaway:** the type subtitle and the "– open" link between a saved resource and its live tab are the best ideas here. The two-column Tabs | Resources page is the core screen to copy into the side panel (stacked rather than side by side).

### 2.6 Restore and backups ("Previously open")

- Entry points: ⟲ icon on the Tabs card, "Restore previous tabs…" in the space menu, the "restore previous tabs" link in an empty space.
- **Popover** (≈ 300 px wide, anchored under ⟲): header "**Previously open**". The explainer adds a right-aligned **"ON ANY COMPUTER ▾"** device filter. Body: favicon + title list of that snapshot, with clickable rows to **restore one tab**. Footer: **◀◀ (older)** blue circle · relative time "**13 seconds ago / 1 minute ago / 21 minutes ago**" · **▶▶ (newer)** · then ⬇ download icon · CANCEL · primary **RESTORE N TABS** (the count follows the snapshot).
- Behaviour: stepping ◀◀ reveals tabs closed earlier, and the snapshot that still has the accidentally closed tabs offers "RESTORE 6 TABS". Restore adds them back to the space's Tabs list. Help docs: unlimited sessions per space, hourly backup snapshots during active work.
- No diff view (what's new vs. current), no checkboxes for partial restore (only click-one or restore-all), no global, cross-space timeline in the videos.
- **Settings › Tab Management › Session restore:** "Manually restore previously open tabs when I open a workspace" vs "**Automatically** restore previously open tabs when I open a workspace".
- **Tabla takeaway:** the snapshot-stepper popover is simple and good; copy it. Improve it with (a) checkboxes for a selective restore, (b) a diff tint for "closed since this snapshot", (c) a global "Recently closed across all spaces" view, (d) local-first snapshots, since Workona needs its cloud.

### 2.7 Universal Search (⌥S) / Find & Create

- A **centred modal on a dimmed, blurred page** (~470 × 370 px). The input placeholder reads "Search Chrome, Drive, Workona, & more", with a **⌥S** key hint at the right edge.
- **App filter row** of monochrome icons under the input: ∞ **Universal** (default, tooltip "Universal search") · create/new · Google Drive · 🔖 resources · ✓ tasks · ≡ notes · calendar · Figma · … · GitHub · ⋯ more. The active filter is coloured and underlined. **Typing an app name turns into a removable chip** (`drive ×`, `new ×`).
- **Results row:** favicon · title · blue "**– open**" if it is open as a tab · **coloured outline pill naming the space** it lives in (Quarterly Planning red, Website Redesign purple, Client Rebrand green, in the space's own colour) · on hover/selected: ↗ open-in-new-tab and 🔖 (filled blue if already a resource). The first row is highlighted (keyboard cursor).
- Tooltips: on the space pill, "**Go to tab in Website Redesign ↵ RETURN**"; on ↗, "**Open in new tab ⌘ RETURN**". So the default action jumps to the existing tab across spaces, and the modifier forces a copy.
- Groups: **RECENT**, **SUGGESTED** dividers (Drive filter), plus "Go to Google Drive" as the first row. Footer link "**Show archived**".
- Drive filter before connecting: empty state with large Drive logo, "Find any doc in Google Drive with lightning fast search." and **CONNECT TO GOOGLE DRIVE**.
- 🔖 on a result opens a side popover: favicon/title/✎, **Workspace** select ("– current"), **Resource Section** select, CANCEL / red **REMOVE** (when already saved).
- **`new` mode:** "New Google Doc / Sheet / Figma File / Notion Page / Lucidchart Diagram / Google Slides / Asana Task / Gmail Email / Google Search / Google Image Search". `new client` lists the user's **doc templates** ("New Client Brief"…). ⌥N jumps straight here.
- **Tabla takeaway:** copy the **space pill on every result** and "go to existing tab first, ⌘↵ for new". Skip the cloud-app connectors (out of scope). Add scopes Tabla needs: open tabs, saved resources, closed or snapshot tabs, history, with chip filters (`tabs ×`, `saved ×`).

### 2.8 Tab suspension

- Lives in **Settings › Chrome › Tab suspension** (current) or Settings › Tab suspension (2022), with a header toggle and the subtitle "Reduce the memory that Chrome uses. Suspended tabs look just like normal tabs, but they're weightless." A banner reads "How does tab suspension work? Watch the video".
- **Suspend Tabs:** ○ Manually suspend tabs · ● Auto-suspend inactive tabs → ● Keep max of [25 ▾] recent tabs in memory and suspend the rest / ○ Automatically suspend tabs after [30 minutes ▾] · ☑ Restore tabs in a suspended state.
- **Unsuspend Tabs** (2022 UI): ○ Manually unsuspend · ● Auto-unsuspend tabs when I click on them.
- **Exclusions:** ☐ Never suspend pinned tabs · ☑ Never suspend tabs that are playing audio or video · ☐ Never suspend tabs from this list → textarea with placeholders "Exclude entire domain: example.com" / "Exclude specific page: https://example.com/page".
- Tab lists show no suspended state ("look just like normal tabs"). The explainer animates per-app MB bars falling to 0 MB, the only "proof" a user gets.
- **Tabla takeaway:** copy the settings model (count-based default 25, time-based option, exclusions). Unlike Workona, show the state: a dimmed row or ⏸ glyph, and a memory-saved counter, which gives the "proof" Workona only shows in marketing.

### 2.9 Settings, export, shortcuts

- **Settings modal** (two-pane, left nav, **DONE** bottom-right, version string bottom-left). Current nav: Account ▸ (Account, Teams, **Export data**) · Chrome ▸ (Chrome extensions, **Tab management**, **Tab suspension**, **Shortcuts**, Mobile apps) · Apps · Spaces · Templates · Upgrade. 2022 nav: Account, Teams ↗, Browser extensions, Mobile apps, Tab management, Tab suspension, Tasks, Shortcuts, Export data. Settings pages have URLs (`/0/settings/tabs`, `/0/settings/suspension`).
- **Tab Management page (2022):** header toggle; *Opening workspaces*: ● Open workspaces in the current window (default) + ☑ Hide the previous tabs in a minimized window (recommended) / ○ Open workspaces in separate windows · *Sidebar*: ☑ Group open workspaces at the top · *Session restore*: manual vs automatic.
- **Export:** "Export Your Data. We believe you should use software because you want to, not because you're locked in. Your data is yours, and you can export it at any time." It lists Spaces, Tabs, Resources, Notes, Tasks → **EXPORT DATA** → a standalone page `workona.com/export/mydata/` with format radio **Text / JSON** → **BEGIN EXPORT** → **re-auth dialog** ("To continue, we need to verify it's you") → "Processing spaces… 66%" spinner → ✓ "**Download my data**", a client-side `blob:` download (`userData-<uuid>.txt`). The copy says data must be "decrypted", which points to encryption at rest or end to end.
- **Shortcuts** (from video narration and help text; no screen shown): ⌥S universal search, ⌥N new space/doc, ⌥D Tab Manager popup (save/move current tab), ⌥A switch to last space, ⌥W close current space, ⌥F (2019 Find & Create). Keycaps "⌥ + S" appear as an on-screen overlay in the search video. Chrome's own `chrome://extensions/shortcuts` handles rebinding.
- **Import:** not shown in any video.
- **Tabla takeaway:** keep the export copy's no-lock-in promise (as a promise, not a paywall), and offer **JSON + HTML-bookmarks + Markdown export and import** locally, with no re-auth round trip. Show a Shortcuts sheet in the product; Workona hides it in settings.

### 2.10 Micro-interactions worth copying

| Interaction | Where seen |
|---|---|
| Drag a multi-select out → ghost "☑ 4 tabs" chip; sidebar shows a big dashed "drop to create" target | tab-manager 0:20, sf-move 0:36 |
| After a drop, the create dialog opens inline (name, template dropdown, Add people), and the window's tabs swap | tab-manager 0:24 |
| Toast + UNDO after every move | sf-move 0:48 |
| Autosave text animates through three states beside the title | mat 3:40 |
| Hover a sidebar space → peek its tabs, close one without switching | sf-restore 0:24 |
| Saved-resource ↔ open-tab mirroring: "– open" suffix, blue left bar, filled bookmark | tab-manager 1:52, sf-auto-suspend 0:28 |
| Every result and picker labels its space with that space's colour | universal-search 0:28 |
| Paid features stay in the menus with a ⚡ badge instead of hidden | sf-open-new-window 0:40 |

---

## 3. Gaps and opportunities for Tabla (from the frames)

1. **No per-tab state cues.** Suspended, pinned, audio and duplicate tabs all look the same in Workona's list. Tabla can show them.
2. **Duplicate handling is a blind bulk action.** Tabla can show a count and preview, keep the most recent or active copy, and offer undo.
3. **Restore is per-space and restore-all-or-one.** Tabla can add checkboxes, a diff tint, and a global recently-closed timeline that works offline.
4. **Heavy host model.** A pinned tab per window plus a hidden minimized window. Tabla's side panel and action badge make both unnecessary.
5. **Cloud-dependent.** Export needs re-auth and server processing, and restore depends on cloud snapshots. Local-first IndexedDB snapshots make Tabla faster and private by default.
6. **Paid walls on archive, templates and property fields.** Tabla can decide what to keep free on purpose; archive in particular is basic hygiene.

## 4. Caveats

- SkillFlow Tech videos are third-party, Windows, Free plan, recorded 29–30 Dec 2025 (on-screen clock). UI strings are read from 720p frames, so small text (menu shortcuts, counts) was checked on 2–4× crops but may contain OCR-style misreadings.
- Official videos are from 2022 and use the "workspace" naming. Several layouts have changed since (§ intro).
- Side Panel, New Tab extension, Tab Suspender popup, shortcuts screen and import were not on video. Use the help-centre research for those.
