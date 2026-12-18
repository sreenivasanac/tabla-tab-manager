# 02 — Reddit (r/Workona) and open-source landscape

Research date: 2026-12-17. Scope: what Workona users love and hate, every tab-loss story found in r/Workona, and how open-source workspace managers solve (or fail at) the same problems on Chromium MV3. Architecture and API notes only; no code was copied from any repository.

**Sources and their limits**

- Reddit came through the Arctic Shift archive (the reddit MCP had no live API credentials). Scores and comment counts are missing, and r/Workona's archive ends at **2024-11-08**: the sub is small (about 68 posts from 2021-12 to 2024-11), so every post was listed and the relevant ones were read in full. Several keyword searches on large subs (r/chrome, r/productivity) timed out; the key r/chrome thread was read directly.
- Recent (2025–2026) user sentiment came from Chrome Web Store and Firefox Add-ons review aggregations found via Exa, marked as such below.
- GitHub data (stars, licenses, last push) is live from the GitHub API on 2026-12-17.
- Chrome API facts were checked against the official Chrome extension docs (Context7).

---

## TL;DR for Tabla

1. **Data loss is the problem.** Across r/Workona, the Firefox store and Chrome store reviews, the top complaint is "it lost / overwrote / duplicated my tabs". People forgive pricing and bloat. They do not forgive data loss. Tooltivity's read of 500 Chrome Store reviews (Dec 2026) puts "stops working or loses state" at 32 reviews averaging **2.22★** against a 4.25★ store average.
2. The failures fall into **seven recurring patterns** (§A3): (1) taking over existing windows and groups on first run, (2) fights with the browser's own crash restore, (3) losing the window↔workspace binding after a restart, (4) stale snapshots overwriting live tabs, (5) races during rapid switches, (6) tab-group loss, and (7) account, server or paywall lockout. Each needs an engineering guarantee, not a support article.
3. **Workona's best safety feature was per-space history** ("Restore previous tabs"). Users who found it were happy. Most never knew it existed. Tabla should make version history and undo visible, not hide them in a ⋯ menu.
4. **Open-source landscape:** no OSS Workona clone has real traction yet (all have under 40 stars, most under 5). The serious session tools (Tab Session Manager 2.5k★, Sidebery 4.8k★, Tab Stash 1.1k★) are session or sidebar tools, not workspace switchers. `arsprengel/open-workspaces` (MIT, Oct 2026) is the most thoughtful design for window↔space switching. Its changelog is effectively a catalogue of the race conditions Tabla must avoid. `TabSlate` (AGPL) has the most rigorous sync and tombstone design.
5. **MV3 engineering consensus:**
   - Use native `chrome.tabs.discard`, never placeholder pages.
   - The service worker is the single writer, with debounced, serialized writes.
   - Keep state in IndexedDB (or `storage.local` with `unlimitedStorage`).
   - Use an "intent journal" before any destructive switch.
   - Soft-delete with tombstones; never hard-delete on sync.
   - Re-bind windows to spaces by URL fingerprint after a restart.

---

## Part A — r/Workona deep dive

### A1. Features users "can't live without"

| Feature | Evidence |
|---|---|
| **Tab state as mental context**: switching between ~10 projects a day without losing state | "It's the first tool to really capture web tab state as mental context… I need to switch back and forth between them" ([I really love this tool](https://reddit.com/r/Workona/comments/t4dxx9/i_really_love_this_tool/)) |
| **Per-space restore and history** ("Restore previous tabs", older sessions) | Official reply on [Tabs just disappeared for no reason?!](https://reddit.com/r/Workona/comments/x48n0t/tabs_just_disappeared_for_no_reason/): OP: "Oh wow, that's great. Never noticed it before!" The r/chrome review also says Workona "keeps multiple snapshots of each session so… I can quickly revert back to yesterday's tabs" ([tabXpert review vs Workona](https://reddit.com/r/chrome/comments/r487gv/tabxpert_review_after_using_it_for_a_week_heavily/)) |
| **Cross-device and cross-browser sync** | "my main use case with Workona is being able to sync tabs and workspaces between browsers and computers" ([If I upgrade – what happens in a future downgrade?](https://reddit.com/r/Workona/comments/1gm6kzw/if_i_upgrade_what_happens_in_a_future_downgrade/)) |
| **Tab suspension** (memory) | [What Tab Suspension settings work best for you?](https://reddit.com/r/Workona/comments/rbgm6t/what_tab_suspension_settings_work_best_for_you/); Workona's own replies cite suspension as the RAM answer |
| **Resources** (saved links in sections), share links, templates | [Quickly Move Tabs to Resources](https://redd.it/ranqm0), [How I Use the Share Link](https://redd.it/rcon9z), [Workona is a blueprint for Vivaldi workspaces (Vivaldi forum)](https://forum.vivaldi.net/topic/93211/workona-is-a-blueprint-for-effective-workspaces-in-vivaldi) |
| **"You will always have access to everything you saved"** (legacy free tier) | Early-adopter description of the downgrade behaviour in [1gm6kzw](https://reddit.com/r/Workona/comments/1gm6kzw/) |

### A2. Top complaints and regressions

**Reliability and performance**
- *Slowness and RAM*: "I am not able to use chrome with Workona plugged in. Even with less than 10 tabs" and "it does the complete opposite of what it's supposed to do". Workona replied that a new version had shipped two weeks earlier ([Chrome is slow since I downloaded Workona](https://reddit.com/r/Workona/comments/17e5si4/chrome_is_slow_since_i_downloaded_workona/)). Also [High RAM with 1 workspace and 3 tabs](https://reddit.com/r/Workona/comments/yce0bi/) and [RAM usage](https://reddit.com/r/Workona/comments/1ehm357/ram_usage/).
- *Slow cold start*: "Workona would open its tab first and load tabs from the last session one by one (which is sometimes a hit or miss)" ([r/chrome review](https://reddit.com/r/chrome/comments/r487gv/)).
- *Service and login dependency*: [Workona stopped working completely](https://reddit.com/r/Workona/comments/1buc8is/) ("nor revive any tabs that were previously suspended"), [Workona broke. Unable to use any feature nor access the main page](https://redd.it/1bgz37u), [Workona seems to be down?](https://redd.it/yql1w3), [Microsoft Edge – will not login](https://redd.it/1em40kw). A 2025 store review says it "every 4th day… stops working and asks you to log in once again" (Tooltivity aggregation).
- *Is it even maintained?* "Is it even being developed? Is there a product roadmap?" ([Fan of workona but…](https://reddit.com/r/Workona/comments/1aez2zz/fan_of_workona_but/)).

**Pricing and paywall pain**
- In 2021 the free tier changed overnight from about 10 spaces to 5 spaces and 3 resource sections. Workona picked which spaces stayed editable, and nag pop-ups fired "every time I tried to move some tabs". The CEO later apologised ([MPU Talk: Workona Unpleasantness](https://talk.macpowerusers.com/t/workona-unpleasantness-a-mini-rant/25254)).
- Confusion persists: [Limited to 5 spaces as of June 2023?](https://redd.it/18ycb7k), [How do I get a Legacy-free account?](https://redd.it/18xuq87). One user buys Pro for a month twice a year just to reorganise ([1gm6kzw](https://reddit.com/r/Workona/comments/1gm6kzw/)).
- Billing: "it charged me for the next month without my consent… they responded… to tell me to 'deal with it'" ([r/chrome review](https://reddit.com/r/chrome/comments/r487gv/)).
- 2026 aggregators describe the free plan as "5 (previously 10, reduced in late 2024)" at $7–8/month for Pro (SupaSidebar, Amazing Tabs). Treat these as marketing pages from competitors.

**Bloat (Docs, Notes, Tasks, Teams)**
- "I didn't use any of those 3 features [Notes, Tasks, Uploads]… there are plenty of other tools for that… please keep [it] focused on tab/session management" (OP of the r/chrome review). A dissenting commenter wants a minimal Notes feature: "a small space to record my progress".
- Third-party summaries repeat the same theme: "too heavy… started feeling like a second project-management tool" (Amazing Tabs blog) and "team focused and overly complex for personal use" (r/productivity, quoted by SupaSidebar).

**UI annoyances**
- Pinned tabs "pin a tab in one session and same tab would show up in all other sessions… janky" (r/chrome review).
- The Workona tab has to sit pinned in every window. Users ask how to hide the "Hidden Tabs" window from Alt+Tab ([10ggr7m](https://redd.it/10ggr7m)) and from the system tray ([yfpv3c](https://redd.it/yfpv3c), [xics4c](https://redd.it/xics4c)).
- An "X" that closes everything with no confirmation ([1cwedr6](https://reddit.com/r/Workona/comments/1cwedr6/)).
- "Workona doesn't save back button history?" ([urr1yp](https://redd.it/urr1yp)). There is no extension API to restore per-tab navigation history ([tabXpert author in r487gv](https://reddit.com/r/chrome/comments/r487gv/)).
- Dark mode request ([ued972](https://redd.it/ued972)).
- Suspension allow-list ignored: [Tab Suspension "Never suspend tabs from this list" not working properly](https://redd.it/193d7k3).

### A3. Every tab-loss / vanished-space / overwrite story found, with likely root cause

Workona never publishes root causes. The cause column is our engineering reading of the symptom, not a confirmed post-mortem.

| # | Thread (date) | Symptom | Likely failure mode |
|---|---|---|---|
| 1 | [Tabs just disappeared for no reason?!](https://reddit.com/r/Workona/comments/x48n0t/) (2022-09) | Whole workspace emptied. A commenter loses "several tabs every day" across five spaces of 10–36 tabs. | Saved state overwritten by a partial live snapshot (window closing or tab churn captured mid-flight). Recoverable only through per-space history. |
| 2 | [Losing tabs in Workona](https://reddit.com/r/Workona/comments/12b0zgb/losing_tabs_in_workona/) (2023-04) | Loses 3–5 tabs at a time, daily, getting worse over time. Replies: "tabs didn't save… open and are rearranged and lost" and "happens daily for me too". | Same as #1, plus divergence in the incremental diff that compounds as the tab count grows. Workona says a "new version… far more reliable" (an architecture migration in 2023). |
| 3 | [Workona lost my tabs. No way to ever getting them back](https://reddit.com/r/Workona/comments/10r9rjy/) (2023-02) | "lost many of my tabs… suddenly, without any crashes… The Workona team stated that they can't do anything." Second time in a year. | Server-side state lost or overwritten with no retained history, so support had nothing to restore from. **No local backup existed.** |
| 4 | [Workona completely messed up 1000+ tabs](https://reddit.com/r/Workona/comments/190o5he/) (2024-01, Vivaldi/macOS) | On first run, about 1,040 open tabs were "converted" and most became copies of WhatsApp Web. | **First-run takeover of existing windows**, combined with a tab-identity mix-up (one URL mapped onto many tab slots) on an unsupported Chromium fork. Workona's reply blamed the browser. |
| 5 | [Duplication issue](https://reddit.com/r/Workona/comments/1bt6zbr/duplication_issue/) (2024-04, 200+ tabs) | Tabs duplicated 2–3× and reordered. Tab C *became* tab B ("when I right click on the back button" it shows C's history). | **Wrong tab-ID↔record mapping during restore.** A restored tab was matched to the wrong saved record, then the save loop overwrote the true record. Classic at scale, when tab IDs are reused or the match is by index. |
| 6 | [Wrong tab display and tab duplication in Firefox](https://reddit.com/r/Workona/comments/1fz4irl/) (2024-10) | Placeholder tabs show the wrong title and icon. Clicking goes to different content. Duplicates and losses on browser start. | **Placeholder-page suspension**: the suspended page's stored title, icon and URL drifted apart from its record. The Firefox store reviews say the same: "hibernated tabs has mismatch of icons and urls". |
| 7 | [Workona for Firefox losing tracking of tabs after restart](https://reddit.com/r/Workona/comments/tx6yw9/) (2022-04) | After a restart, tabs come back but sit in an **unnamed** workspace. Also seen on Chrome. "If I closed 2 separate windows it saves only 1 window." | **Window↔space binding lost.** Window IDs change on restart, and re-matching failed. A multi-window close was racing with the per-window save. |
| 8 | [Force Spaces Use – PC randomly doesn't use space](https://reddit.com/r/Workona/comments/1dkwvto/) (2024-06, paying user) | "Workona virtually never puts any tabs in a space" unless a Workona tab is open in that window. "sometimes the space is saved but somehow none of the tabs in it saved." | **Tracking only works while the Workona UI tab is present.** Windows without it are untracked. Saving was not owned by the background worker. |
| 9 | [Every time I leave a space and come back it restores tabs I don't want](https://reddit.com/r/Workona/comments/1cjbohy/) (2024-05) | Closed tabs come back on every switch, and deleting them inside Workona does not stick. A 2025 store review says the same: "it would revert my tabs back to the original state". | **Stale snapshot wins.** The close events never reached storage (worker asleep, write dropped, or sync pulled an older server copy), so the next switch restores the old list. |
| 10 | [It deleted all my tabs and I can't find them in my history](https://reddit.com/r/Workona/comments/1cwedr6/) (2024-05) | An unguarded "X" during a sync to Linux closed every tab. Not in Chrome's recently closed list, not in Workona history. | **Destructive action with no confirmation, no undo, no snapshot first.** |
| 11 | [All Workspaces Disappeared](https://reddit.com/r/Workona/comments/1eoivhn/) (2024-08), [All my saved workspaces are gone](https://reddit.com/r/Workona/comments/y05ddu/) (2022-10), [Spaces don't appear on new laptop](https://redd.it/176kef3) (2023-10), [Sync not working across Windows 10/11](https://redd.it/1bw3gxk) | Spaces list empty or UI dead. New machine shows nothing. | **Account, session or sync failure that shows up as data loss.** The client trusted the server's empty response, or the auth token expired, and the UI showed nothing. |
| 12 | [Any fix for disappearing tab groups in Chrome?](https://reddit.com/r/Workona/comments/14wynk6/) (2023-07), [Workona removing my chrome tab groups!](https://reddit.com/r/Workona/comments/uo3l6z/) (2022-05) | Tabs survive a switch but **groups vanish** ("groups are all gone or partially gone"). A 2026 store review: "Removed all my tab groups I had built myself in chrome… No disclaimer". | Group metadata (title, colour, collapsed, membership) not in the schema, or written separately from tab membership. First-run takeover also wipes groups. |
| 13 | [Resource section list deleted](https://redd.it/1b4ox9q) (2024-03) | A resources section disappeared. | No soft delete or trash for saved links. |
| 14 | Firefox store reviews (via Exa, [AMO reviews](https://addons.mozilla.org/fr/firefox/addon/workona/reviews/)) | A reinstall "overwrote all the currently open tabs with the tabs I had open back in August". Another user spent "15 hours to individually export all tabs across all workspaces to bookmarks". | **Reinstall or resync let the server's stale state overwrite the live browser** (last-write-wins with the wrong winner). **Export was too weak** to get data out. |
| 15 | Chrome store reviews, 2024–2026 (via [Tooltivity](https://tooltivity.com/extensions/workona-tab-manager/advisor)) | "When Chrome crashed, it had an option to restore the tabs, but it interfered with Chrome… I lost all of my data" (2026-07). "system shut down unexpectedly… every tab I had in my four spaces were completely deleted" (2024-11). "destroyed all 200 of my tabs" (2025-04). | **Two restorers race after a crash.** Chrome's session restore and the extension's restore both run, and the extension then saves the half-restored window as the truth. |
| 16 | Hacker News, 2018 ([Open tabs are cognitive spaces](https://news.ycombinator.com/item?id=16671957)) | "Uninstalling and reinstalling the extension doesn't recreate the 'saved' workspaces." Workona confirms data was only in local storage at the time. | `chrome.storage.local` is wiped on uninstall, and no automatic external backup existed. |

**Failure-mode taxonomy, and the guarantee Tabla needs for each**

| Failure mode | Tabla guarantee (design requirement) |
|---|---|
| F1 First-run takeover of existing windows and groups (#4, #12) | On install, take a full **read-only snapshot** (windows, tabs, groups, pinned state) before touching anything. Never convert existing windows automatically: adoption is opt-in, per window. Offer one-click "undo setup" for 7 days. |
| F2 Crash-restore race (#15, #1) | Detect a browser restart (`runtime.onStartup` plus a session marker in `storage.session`). Let **Chrome restore first**. Hold all writes until the tab set is quiet for N seconds. Then re-bind instead of re-create. Never save a snapshot taken during the startup quiet period over an existing space. |
| F3 Lost window↔space binding (#7, #8) | Re-bind by **URL-multiset fingerprint** (plus pinned and group signature) after a restart. Every window is tracked by the service worker whether or not any Tabla UI is open. |
| F4 Stale snapshot overwrites live state (#9, #14, #3) | **Append-only history.** Each space keeps versioned snapshots, and a save never destroys the previous version. A new version is never committed if it shrinks the space by more than X% without an explicit user close action (the "mass-shrink guard"). Sync uses per-entity versions plus tombstones, never whole-document overwrite. |
| F5 Switch races and tab-identity mix-ups (#5, #6) | **One switch at a time** (a mutex or queue; collapse rapid clicks to the last one). Tag every programmatic tab with an operation ID. Ignore tab events from in-flight operations. Match records by stable keys (Tabla's own tab-record ID kept in session storage), never by index. |
| F6 Group metadata lost (#12) | Groups are first-class records (title, colour, collapsed, member order) written in the same transaction as tab membership. |
| F7 Account, server or paywall lockout (#3, #11, 2021 paywall) | **Local-first.** The full dataset is always on the device, and the server is optional. An empty server response never deletes local data. No feature gate ever makes saved data unreadable. Automatic local backups (rolling JSON or OPFS) that survive bugs. Export in an open, documented format. |

### A4. Power-user workflows and feature requests

- **Scale**: users run 5–10+ spaces with 10–200+ tabs each. One user had 1,000+ open tabs ([190o5he](https://reddit.com/r/Workona/comments/190o5he/)). Bugs show up "when I had 200+ tabs" ([1bt6zbr](https://reddit.com/r/Workona/comments/1bt6zbr/)). The poll [How many workspaces do you currently have in Workona?](https://redd.it/rcoqmy) got no archived replies.
- **Native tab groups ↔ resources**: "I'd like RESOURCE SECTIONS integrated with Chrome's tab grouping… if you 'OPEN ALL,' they would open as a group", and "Resources could be a full-on all-in-one bookmark manager like raindrop" ([Requested Features for Workona](https://reddit.com/r/Workona/comments/rdne2t/requested_features_for_workona/)).
- **Window naming**: manage Chrome's custom window names per space ([rdne2t](https://reddit.com/r/Workona/comments/rdne2t/)). This makes Alt+Tab and Mission Control readable on macOS.
- **Startup behaviour**: "always start with the same tabs" ([urracq](https://redd.it/urracq)). tabXpert's "startup tabs per tag" is cited as a differentiator ([r487gv](https://reddit.com/r/chrome/comments/r487gv/)).
- **Pinned tabs per window, not per space**: users want global pins (mail, chat) that stay put across switches. open-workspaces implements exactly this, see §B.
- **UI surface**: Workona is "tab UI" only and needs a pinned Workona tab per window. tabXpert offers popup, tab and window modes plus a side panel, and users like not needing "a pinned tab in every individual session" ([r487gv](https://reddit.com/r/chrome/comments/r487gv/)). **Recommendation:** a toolbar popup or command palette for switching, a Side Panel for the persistent list, and the full-page dashboard only for organising. The pinned "home" tab should be optional.
- **APIs, AI and integrations**: [Would LOVE to see APIs / Notes Integrations…](https://redd.it/1ftsdyh), [Workona AI Integration](https://redd.it/1bpparw), "eager to see them expand… APIs" ([t4dxx9](https://reddit.com/r/Workona/comments/t4dxx9/)). Someone built a [Workona export → NextJS site starter](https://redd.it/14pl3eg), which shows users want their data out in a usable form.
- **Mobile**: [Android app?](https://redd.it/18cgk1q), [Any plan of Workona release on Android](https://redd.it/18y61j9), [Cannot access tabs on Android](https://redd.it/xy2xih). A read-only mobile view of spaces is enough for most.
- **Migration**: competitors win users with a **Workona importer** (CloseTab in [1gm6kzw](https://reddit.com/r/Workona/comments/1gm6kzw/); tabXpert "import worked flawlessly" in [r487gv](https://reddit.com/r/chrome/comments/r487gv/); TabSill, Slate). Tabla should ship a Workona JSON import on day one.
- **Arc as an alternative**: [Comparing Workona to Arc for macOS](https://redd.it/12kw0pe), [Finally a better alternative… Arc's sharing](https://redd.it/17hjdvj). Arc's spaces set the UX bar for macOS users.

---

## Part B — Open-source workspace and tab-manager landscape

### B1. Comparison (GitHub API, 2026-12-17)

| Repo | ★ | License | Last push | Storage | Sync | UI surfaces | Switch model |
|---|---|---|---|---|---|---|---|
| [arsprengel/open-workspaces](https://github.com/arsprengel/open-workspaces) | 2 | MIT (+ Preact/htm notices) | 2026-12-10 | `chrome.storage.local` + `unlimitedStorage` | None yet (roadmap: bring your own Drive, Gist or WebDAV) | Pinned home tab, popup quick-switcher (Alt+A), **Side Panel** (Alt+S), dashboard | Swap tabs in place within one window (or a new window) |
| [tabslate-dev/TabSlate](https://github.com/TabSlate-dev/TabSlate) | 3 | **AGPL-3.0** | 2026-11-30 | **IndexedDB** (`tabslate-db` v3); storage.local/session only for auth | Self-hostable server or official cloud: push queue + SSE + pull, LWW, tombstones | **New Tab override**, popup, search overlay (iframe via content script) | Collections and saved groups (a Toby-style library, not live window switching) |
| [caijinyc/pin-tabs](https://github.com/caijinyc/pin-tabs) | 39 | MIT | 2026-05-08 | Local extension storage | **GitHub Gist** (bring-your-own token) because the data is too big for `storage.sync` | Popup (Cmd+E), full tab page | Space → Project hierarchy; auto-group tabs by project; dedupe opens |
| [furybee/chrome-tab-modifier](https://github.com/furybee/chrome-tab-modifier) (Tabee) | 707 | MIT | 2026-12-16 | `storage` (rules) | — | Options page, **Side Panel**, content script on `<all_urls>` | Not a workspace manager: URL rules rename, re-icon, pin, group and mute tabs |
| [pfcao/abookmark](https://github.com/pfcao/abookmark) | 153 | none listed | 2024-03-18 | **Native bookmarks as the database** | Through browser bookmark sync | Full app page, in-page top bar | "Sailing": two-way binding of a bookmark folder ↔ a window. **The repo holds docs only; no source code.** |
| [liyu1981/tabverse](https://github.com/liyu1981/tabverse) | 4 | MIT | 2026-12-17 | Local storage | **Self-hostable server** in the same repo (backup, sync, global search) | Tab per window | One "tabverse" per window, many open at once; AI through Chrome's local Prompt API (Gemini Nano). Chrome only. [Show HN, 2026-10](https://news.ycombinator.com/item?id=50240121) |
| [tashuo/spacetab](https://github.com/tashuo/spacetab) | 0 | MIT | 2026-05 | `storage.local` (with a corrupt-data backup) + `storage.session` | — | Full-page manager, optional New Tab | **Hidden minimised "vault" window**: switching is `tabs.move` between windows, no reload; 8-second undo toast |
| [alexbabintsev/slate](https://github.com/alexbabintsev/slate) | 3 | MIT | 2026-11 | In Chrome | Planned | Popup | Project = a real Chrome window; closing it saves the tabs |
| [s3rgiosan/doca](https://github.com/s3rgiosan/doca) | 1 | — | 2026-11 | Local-first | — | Docked window | Swap in place; only the first tab loads |
| [Tai-ch0802/arc-like-chrome-extension](https://github.com/Tai-ch0802/arc-like-chrome-extension) | 39 | — | 2026-11 | — | — | Side Panel vertical tabs | Workspace = its own window; re-binds after restart |
| [deanoemcke/spaces](https://github.com/deanoemcke/spaces) | 72 | — | 2025-08 | — | — | Popup + page | The original "window = space" model (by the Great Suspender author) |
| **Reference session tools** | | | | | | | |
| [sienori/Tab-Session-Manager](https://github.com/sienori/Tab-Session-Manager) | 2,511 | — | active | **IndexedDB** (`sessions` store) + `navigator.storage.persist()` | Google Drive `appDataFolder`, one file per session, LWW by `lastEditedTime`, deletes queued | Popup | Sessions and snapshots, not live spaces |
| [mbnuqw/sidebery](https://github.com/mbnuqw/sidebery) | 4,800 | — | active | Local | Firefox Sync | Sidebar (Firefox only) | Panels as isolated workspaces |
| [josh-berry/tab-stash](https://github.com/josh-berry/tab-stash) | 1,121 | — | active | **Bookmarks** | Firefox Sync | Sidebar (Firefox) | Stash tabs as bookmarks |
| [web-dahuyou/NiceTab](https://github.com/web-dahuyou/NiceTab) | 823 | — | active | Local | Gist / WebDAV | Page | OneTab/Toby replacement |
| [greatsuspender/thegreatsuspender](https://github.com/greatsuspender/thegreatsuspender) | 5,075 | — | (historic) | — | — | — | The cautionary tale for placeholder suspension (see B3.2) |

Other new 2025–26 entrants with almost no stars: TabPlex, ZMelliti/tablio, ntrezowan/workspace01-chrome, rometech-tools/tabvault, RedThoroughbred/TabVault, dublyo/sessionat (a Chromium fork with an MCP server). Commercial closed-source competitors seen in reviews: tabXpert, Partizion, Toby, CloseTab, TabSill, CoolDesk, SupaSidebar, Tab Folio.

**Takeaway.** The space is crowded with week-old clones and empty of a *trusted* open-source Workona alternative. The gap Tabla can own is a durability guarantee you can verify (history, tombstones, backups, tests), plus scale (600+ spaces) and optional self-hosted sync.

### B2. What to learn from each named repo

**open-workspaces (primary inspiration).** Architecture as stated in its README and changelog:
- **The service worker is the only writer.** The popup, side panel and dashboard send it messages and re-render from `storage.onChanged`.
- **Debounced saves** that ignore tab churn while a switch is in progress and while a window is closing.
- **Switch order:** save the current window, create the target's tabs and groups, then close the old tabs. Windows with unsaved tabs are never replaced.
- **Lazy restore:** inactive restored tabs are `discard`ed as soon as their URL commits, so they cost no memory.
- **Restart re-binding** by comparing URLs, because window IDs change.
- **Pinned tabs belong to the window**, not the space, so mail and chat stay open across switches. An optional pinned "home" tab per window.
- **Audible tabs, picture-in-picture and calls survive a switch.** They "wait" in a collapsed tab group at the end of the window and close 5 minutes after going quiet. The same mechanism gives "keep running" tabs and an optional 5–60 minute warm cache of the previous space.
- **Changelog of fixed races, which reads as a checklist for Tabla's test suite:**
  - a save finishing late during a switch stored a half-switched list;
  - rapid clicks made spaces "swallow each other's tabs", fixed by serializing switches and keeping only the last request;
  - a tab that closed itself (a login redirect) stopped the closing of the tabs after it;
  - a waiting tab whose page changed (the next video) was mis-attributed after a restart;
  - a user's own tab group named like a space was taken for the space's waiting group, fixed with an invisible marker in the group title;
  - Helium shares pinned tabs between windows and resurrects closed pinned tabs, so home tabs piled up;
  - when the browser refused to group tabs (mid-drag), every tab was closed, fixed by retrying instead;
  - Ctrl+Shift+T of a window mixed groups;
  - a single dragged-out tab could take over a closed space.
- **Testing:** headless-Chromium smoke tests. Note: branded Google Chrome 137+ ignores `--load-extension`, so use Chromium, Chrome for Testing or Helium.

**TabSlate.** The most rigorous **sync** design in the set, worth borrowing (not copying):
- IndexedDB with atomic cross-store transactions and batched reads in one transaction.
- Soft-delete states 0 → 1 → 2. State 2 is a permanent, non-resurrecting tombstone, and **only the server can purge**: "the client never runs a local expiry timer".
- A lifecycle **intent journal** in IndexedDB that survives restarts.
- An ordered, staged push (root → children → bookmarks → delete), with each stage confirmed before the next.
- A per-entity push queue (2 s debounce, chunked under 900 entities / 384 KiB) plus SSE notifications, with leader election across extension pages (30 s lease) and a 5-minute pull fallback.
- A `protocol_version` and a capability-gated one-time full pull for migrations.
- **Caveat:** entity-level LWW by `updated_at` still loses concurrent edits to the same entity. Tabla should keep **per-space version history** on top of LWW, so a losing write is recoverable.

**pin-tabs.** A two-level hierarchy (Space → Project). Auto-group tabs by project on open. Search ranked by open frequency. Dedupe (focus the existing tab instead of opening a duplicate). Collapse every group except the active one. Gist backup as zero-infrastructure sync. Shows that `storage.sync` (about 100 KB) is unusable for this data.

**Tabee (chrome-tab-modifier).** Tabla's "AI-native" rules (auto-pin, auto-group, rename by URL) can follow its **rule-engine** model. Its manifest shows the cost: a content script on `<all_urls>` and broad host permissions. Tabla should prefer `tabs` plus `tabGroups` events with no host permissions, so the Chrome Web Store review is easier and privacy is better.

**abookmark.** A bookmark is a sleeping tab and a tab is a living bookmark. Using native bookmarks as the store gives free cross-device sync and survives uninstall. **Its own docs warn "sailing is dangerous, make a backup first".** Two-way binding between live tabs and a persistent store is exactly where data loss happens. Optional for Tabla: a "mirror spaces to a bookmark folder" export as a second, uninstall-proof backup.

**SpaceTab.** The **hidden vault window** (inactive spaces stay loaded in a minimised window; switch = `chrome.tabs.move`) gives instant switches with scroll position kept. The trade-offs: memory, a stray window in Mission Control and Alt+Tab (the same complaint Workona users had about "Hidden Tabs", [10ggr7m](https://redd.it/10ggr7m)), and macOS focus jumps. The **8-second undo toast after every switch** is worth copying.

### B3. Chromium MV3 engineering patterns and traps (Chrome 130+)

#### B3.1 Clean window ↔ Space switching

- **Serialize.** One switch at a time, with a queue that keeps only the latest request. The OW changelog shows the alternative: tabs leak between spaces.
- **Operation fencing.** Before any programmatic `tabs.create`, `tabs.remove` or `tabs.move`, record an `opId` plus the expected tab IDs in memory **and** `storage.session`. Event handlers (`onCreated`, `onRemoved`, `onUpdated`, `onMoved`, `onAttached`/`onDetached`, `tabGroups.*`) check the fence and drop events the operation caused. Release the fence only after a settle period with no events (about 300–500 ms), not on an `await`, because the browser emits trailing events.
- **Create before remove.** Build the target space's tabs (discarded or lazy), activate the target, **then** close the old tabs. A failure leaves extra tabs, never missing ones. Never close the last tab of a window (that closes the window); keep a home, anchor or target tab first.
- **Don't save during a switch or a window close.** `windows.onRemoved` fires after the tabs' `onRemoved` events with `isWindowClosing: true`. Treat `isWindowClosing` removals as "the space is closing", not "the user closed these tabs". This is the most likely cause of Workona's "saves only 1 window" and empty-space reports (#1, #7).
- **Pinned tabs:** default to window-scoped pins that stay across switches (Workona's per-space pins confused users). Optionally make pins space-scoped.
- **Active, audible or busy tabs:** check `tab.audible` and the `mutedInfo`, and keep such tabs running in a collapsed "parking" group or the vault, rather than closing them. Pages with unsaved form state can't be detected without content scripts. A per-tab "keep running" toggle is the honest answer, together with a notice that closed tabs reload.
- **Flicker:**
  - Swapping in place in one window avoids new-window flicker on macOS. Create the new tabs inactive, then make one `tabs.update({active:true})`, then remove in one batched `tabs.remove([ids])` call.
  - Opening a space in a new window: `windows.create({url:[...], focused:true})` with the first URL only, then add the rest discarded.
  - `windows.create({state:'minimized'})` is the vault pattern.
- **Restart re-binding:** match windows to spaces by URL fingerprint (normalised URLs, compared as a multiset; tolerate fragment, query and redirect drift) after `runtime.onStartup`. Wait until Chrome's session restore has finished (no tab events for a few seconds, and the expected tab count reached).
- **New Chromium features to handle:**
  - **Split View** (`splitViewId`, Chrome 140+): two tabs in one view must be saved and restored as a pair, or the switch breaks them.
  - `tab.frozen` (Chrome 132+).
  - Helium shares pinned tabs between windows (OW changelog).
  - The `browser.*` namespace has been available in Chrome since 148.

#### B3.2 Tab suspension: native discard vs placeholder pages

- **Use `chrome.tabs.discard(tabId)`.** The tab keeps its real URL, title and favicon in the tab strip and reloads when activated. It cannot discard the active tab. Also set `autoDiscardable: false` on tabs the user pins as "keep running" (Chrome 54+).
- **Placeholder pages** (an `chrome-extension://…/suspended.html?url=…` page, or Workona's web-URL redirect page) store the real URL inside another URL. Failure modes:
  - Uninstall, extension ID change or a store takedown leaves hundreds of dead tabs. This happened in 2021 when The Great Suspender was removed from the store.
  - Chrome's history, sync, "recently closed" list, export and other tab managers all see the placeholder URL instead of the real one.
  - The title and icon drift from the record. That is r/Workona #6 and the AMO "mismatch of icons and urls" review.
  - Workona's workaround (a web URL with a JS redirect) survives uninstall but leaks every suspended URL to Workona's domain on each restore. Users read this as a privacy problem ("it LOOKS LIKE A VERY SERIOUS CONFIDENTIALITY ISSUE", AMO review).
- **Restoring without loading:** `tabs.create` has no `discarded` flag. Create the tab inactive with its URL, then call `discard` once `onUpdated` reports the URL committed (`changeInfo.url` or `status: 'loading'` with a URL). That is OW's approach. For very large spaces, open only the active tab plus N neighbours and keep the rest as records the user opens on click ("lazy materialisation"). Don't open 300 tabs just to discard them.

#### B3.3 MV3 service worker lifecycle

- The worker stops after **30 s of inactivity**, when a single event or API call takes over **5 min**, or when a `fetch` response takes over 30 s. Every extension event and API call resets the timer (Chrome docs). Global variables can vanish at any moment. See also [Your MV3 service worker will die mid-session (dev.to, 2026-12)](https://dev.to/alapha888/your-mv3-service-worker-will-die-mid-session-persist-the-tab-cache-not-just-the-sessions-2872).
- **Patterns:**
  - Register all listeners synchronously at the top level.
  - Keep the hot index (tabId → spaceId, windowId → spaceId, the in-flight `opId`) in `chrome.storage.session` (about 10 MB, in memory, survives worker restarts but not a browser restart). Rebuild it from `tabs.query` and `windows.getAll` on wake.
  - **A durable write-ahead journal:** append the intent first (`{op: 'switch', from, to, snapshotBefore}`) to IndexedDB, perform the operation, then mark it committed. On wake or startup, replay or roll back any uncommitted intents. This is how Tabla turns "the worker died mid-switch" into a recoverable event.
  - **Debounce saves** (Tab Session Manager uses 1.5 s; OW debounces per window). Flush right away on `windows.onRemoved` and before any switch.
  - Use `chrome.alarms` for periodic snapshots and backups (minimum period 30 s), not `setInterval`.
  - Avoid keep-alive hacks. An open Side Panel or popup port only keeps the worker alive while it is open.

#### B3.4 Storage and scale (600+ spaces, 7,000+ tabs)

- **Estimate:** about 7,000 tab records × 300–500 bytes (URL, title, favicon key, group, timestamps) is 2–4 MB, with history versions on top. `chrome.storage.local` allows **10 MB** (5 MB in Chrome 113 and earlier), measured as JSON. With `unlimitedStorage` the cap is lifted for `storage.local`, IndexedDB, Cache Storage **and OPFS**. `storage.sync` (about 100 KB total, 8 KB per item) is unusable, as pin-tabs found.
- **Recommendation: IndexedDB as the source of truth.** Object stores for `spaces`, `tabs` (indexed by `spaceId`), `groups`, `versions` (append-only snapshots per space), `journal` (intents) and `tombstones`. Reasons:
  - partial reads and writes (no rewrite of one big JSON blob on every tab change, which is what makes `storage.local` slow and racy at scale);
  - transactions across stores (TabSlate's atomic bulk write);
  - indexes;
  - Tab Session Manager has proven it in production.
  - Call `navigator.storage.persist()`.
  - Keep **only** small hot state in `storage.session`, and settings in `storage.local`, whose `onChanged` event is useful for pushing UI updates.
- **Writes from multiple contexts:** keep one writer (the service worker), as OW does. If the UI writes too, use `navigator.locks` (or an IndexedDB lease, as in TabSlate) and versioned records with compare-and-set on `version`.
- **Search over 7k tabs and 600 spaces:** an in-memory JS index (MiniSearch or FlexSearch, a few MB) rebuilt from IndexedDB on panel open is enough at this scale. A Rust/WASM index (e.g. Tantivy-wasm) or SQLite-WASM on OPFS only pays off if Tabla indexes **page content** for AI or semantic search; an embeddings store then belongs in OPFS as binary. Treat WASM as phase 2.
- **Backups that survive bugs and uninstall:**
  - rolling daily and per-change-burst JSON snapshots inside IndexedDB, kept for N days, with a visible "Restore point" UI;
  - optional export to a user folder: the File System Access API from an extension page, or `downloads` to a fixed subfolder;
  - optional mirror to a bookmarks folder (abookmark's idea);
  - optional sync to a self-hosted server or bring-your-own storage (Gist, WebDAV, Drive `appDataFolder`).
  - `chrome.storage.local` and IndexedDB are both **wiped on uninstall** (HN 2018, #16), so an external backup is the only defence against uninstall.
- **Avoiding sync overwrite races** (Workona #3, #9, #11, #14):
  - Per-entity versions or a Hybrid Logical Clock, with a device ID, instead of whole-space overwrite.
  - Tombstones with a long TTL. TabSlate's rule is a good one: state 2 is permanent and only the server purges.
  - **An empty or partial server response never deletes local data**, and a pull never removes local entities that have no tombstone.
  - First sync on a new device merges, never replaces (AMO reinstall overwrite, #14).
  - Every remote change that would close tabs or shrink a space by more than X goes through the same mass-shrink guard and is versioned, so it can be undone.
  - TSM-style per-file LWW is simple but loses concurrent edits. Use field-level merge, or keep both versions in history.

---

## Implications for Tabla's core guarantee

> "Users should NEVER lose their saved tabs in Tabla, unless they delete it themselves."

Concrete, testable requirements drawn from the evidence above:

1. **Snapshot before every destructive step:** install, adopt window, switch, close space, import, sync pull. Undo is available for at least 7 days in a visible place.
2. **Append-only history per space**, with a timeline UI that is easy to find (Workona's history was hidden behind ⋯, and users never found it).
3. **Mass-shrink guard:** any write that removes at least 30% of a space's tabs (or more than 20 tabs) without a matching explicit user action is stored as a new version but flagged, and the previous version stays one click away.
4. **The service worker is the only writer, switches are serialized, events are fenced by op ID, and destructive operations are journalled in IndexedDB.**
5. **Startup quiet period:** never persist during browser start or crash restore. Re-bind by fingerprint after it settles.
6. **Native discard only.** No placeholder URLs.
7. **Local-first:** full data on the device, server optional. An empty server response never deletes local data. No paywall ever blocks reading or exporting.
8. **Automatic external backups** (a file or folder, and optionally a bookmark mirror) so data survives uninstall.
9. **Groups, pins, Split View and the active tab are first-class** in the schema.
10. **A regression suite seeded from the open-workspaces changelog races and r/Workona #1–#16**, run in headless Chromium or Chrome for Testing with 600 spaces and 7,000 tabs of fixture data.

## Not covered / follow-ups

- Live Reddit scores and post-2024 r/Workona threads: the archive has none after 2024-11. Live Reddit API credentials would close this gap.
- No repository source code was read beyond READMEs, changelogs, manifests and architecture docs. Claims about internals come from those documents and DeepWiki (Tab Session Manager), not from code review.
- tabXpert, Partizion and Toby internals are closed source.
- Metered spend: Exa reported $0.022 for one advanced GitHub-category search (the other Exa, Reddit, GitHub, DeepWiki and Context7 calls reported $0). No treg calls.
