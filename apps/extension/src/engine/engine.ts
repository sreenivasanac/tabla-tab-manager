import { ulid } from 'ulid';
import {
  ALARM, BRAND, DRAG_LOCK_RETRY_MS, LOCK, MAX_URL_LENGTH, LAZY_MATERIALIZE_NEIGHBORS, PARKED_GROUP_MARKER, PARKED_SOUND_GRACE_MIN, SEARCH_INDEX_MAX_SNAPSHOTS_PER_SPACE, SWITCH_FENCE_SETTLE_MS,
  BackupV1, SettingsSchema, SwRpcRequestSchema, builtInTheme, domainOf, isNewTabUrl, isRealWebsite, isRestorableUrl, looseUrlKey, normalizeRestorableUrl, parseTheme,
  smartSessionTitle, strictUrlKey, SchemaVersionError, originOf, redactShareKey,
  type BackupStatus, type DuplicateGroup, type ErrorCode, type McpWriteOp, type RuntimeView, type SnapshotView, type Space, type SwRpcRequest, type SwRpcResponse, type TabRecord, type UiIntent, type UndoEntryView, type UndoToast,
} from '@tabla/shared-schema';
import { findDuplicates } from '../importer/duplicates';
import { InvalidFileError, planWorkonaImport } from '../importer/workona';
import type { Platform } from '../platform';
import { BackupManager, InvalidBackupError, safeLabel } from '../storage/backup';
import type { WalRow } from '../storage/db';
import type { CommitOrigin } from '../storage/library';
import { EngineCore, RpcError, soft, type Binding, type Tab } from './core';
import { Integrations } from './integrations';
import { SyncEngine } from '../sync/engine';
import { SHUTDOWN_ERROR, TRANSIENT_TAB_ERROR, pickMaterialized } from './pure';

/** How a tab came into a window during a switch, so a failed switch can put it back where it was. */
type BroughtIn = Map<number, { tabId: string; parked: boolean; fromWindowId: number }>;
/** At most this many missing tabs are opened at once after an undo or a move; more stay "not loaded". */
const SYNC_OPEN_MAX = 12;

export class Engine extends EngineCore {
  backup!: BackupManager;
  /** The Mac app bridge, the optional AI keys and the Kosha mirror. */
  integrations!: Integrations;
  /** Sync with the Tabla server and Google Drive, end-to-end encryption and share links. */
  sync!: SyncEngine;

  constructor(p: Platform) { super(p); }

  override start(): Promise<void> {
    const ready = super.start();
    this.ready = ready.then(async () => {
      if (this.bootError) return;
      // First of all: the share hosts this profile knows. The backup and the Mac bridge below send
      // the library out, and a link to the person's own server must already lose its key by then.
      this.sync = new SyncEngine(this);
      await this.sync.loadHosts();
      this.backup = new BackupManager(this.p, this.lib, this.snaps, {
        profileLabel: () => this.profileLabel,
        status: () => this.backupStatus,
        setStatus: async (s) => { this.backupStatus = s; await this.lib.setMeta('backupStatus', s); this.scheduleEmit(); },
      });
      await soft(() => this.backup.schedule(this.settings.backupEnabled));
      if (!(await soft(() => this.c.alarms.get(ALARM.prune)))) await soft(() => this.c.alarms.create(ALARM.prune, { periodInMinutes: 24 * 60 }));
      this.backupIfDue();
      this.integrations = new Integrations(this);
      await this.integrations.start();
      await this.sync.start();
    });
    return this.ready;
  }

  protected override afterSave(): void { this.backupIfDue(); }

  protected override integrationsView(): Pick<RuntimeView, 'companion' | 'ai' | 'kosha'> {
    return this.integrations ? this.integrations.view() : super.integrationsView();
  }

  override async runtimeView(): Promise<RuntimeView> {
    const view = await super.runtimeView();
    return this.sync ? { ...view, sync: this.sync.view() } : view;
  }

  override async idle(): Promise<void> {
    // A sync cycle can start background work and background work can start a cycle: both are waited out.
    for (let i = 0; i < 20; i++) {
      await super.idle();
      if (!this.sync) return;
      const before = this.sync.cyclesRun;
      await this.sync.idle();
      await super.idle();
      if (this.sync.cyclesRun === before) return;
    }
  }

  /** The person took a site permission away in the browser's settings. */
  async onPermissionsRemoved(): Promise<void> {
    await this.ready;
    if (this.bootError) return;
    await this.sync.onPermissionsChanged();
    await this.integrations.onPermissionsRemoved();
  }

  /** A site permission was granted: the share-page script may now run on the person's own server. */
  async onPermissionsAdded(): Promise<void> {
    await this.ready;
    if (this.bootError) return;
    await this.sync.onPermissionsChanged();
    await this.emit();
  }

  /** The browser started or the extension was updated: registrations made at run time are put back. */
  async onInstalledOrStartup(): Promise<void> {
    await this.ready;
    if (!this.bootError) await this.sync.syncShareBridge();
  }

  /** Runs a backup now if one is owed: the first save, or an hourly run the sleeping worker missed. */
  backupIfDue(): void {
    if (!this.settings.backupEnabled || this.frozen() || !this.backup) return;
    this.spawn(this.backup.isDue().then((due) => (due ? this.backup.run() : undefined)));
  }

  // ------------------------------------------------------------------------------------------
  // Tab operations with the safety rules
  // ------------------------------------------------------------------------------------------

  /** Chrome refuses tab edits while the person drags a tab: retry 3 times (100/200/300 ms). */
  private async tabOp<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await fn(); } catch (err) {
        const wait = DRAG_LOCK_RETRY_MS[attempt];
        if (wait === undefined || !TRANSIENT_TAB_ERROR.test(String((err as Error)?.message))) throw err;
        await this.p.clock.sleep(wait);
      }
    }
  }

  /** Removes tabs one at a time so one missing tab cannot abort the rest. Returns the ids that failed. */
  private async removeTabs(ids: number[]): Promise<number[]> {
    const results = await Promise.allSettled(ids.map((id) => soft(() => this.tabOp(() => this.c.tabs.remove(id)))));
    return ids.filter((_, i) => results[i]!.status === 'rejected');
  }

  /** Chrome closes a window with no tabs: before emptying one, make sure a tab will remain. */
  private async ensureAnchor(windowId: number, removing: number[]): Promise<void> {
    const tabs = (await soft(() => this.c.tabs.query({ windowId }))) ?? [];
    const gone = new Set(removing);
    if (tabs.length > 0 && tabs.every((t) => gone.has(t.id!))) await this.c.tabs.create({ windowId, active: true });
  }

  /** Runs `fn` with autosave fenced off for the window, then saves once things are quiet. */
  private async fenced<T>(windowId: number, fn: () => Promise<T>): Promise<T> {
    const nested = this.fences.has(windowId);
    this.fences.add(windowId);
    this.epochs.set(windowId, (this.epochs.get(windowId) ?? 0) + 1);
    try { return await fn(); } finally {
      if (!nested) { this.fences.delete(windowId); await this.saveWindow(windowId, 'settle'); }
    }
  }

  // ------------------------------------------------------------------------------------------
  // Vault
  // ------------------------------------------------------------------------------------------

  /** The minimized window that keeps switched-away tabs alive. Recreated on demand if it was closed. */
  private async ensureVault(): Promise<number> {
    // Switches in two windows run at once: they share one creation instead of opening two Vaults.
    this.vaultOpening ??= this.openVault().finally(() => { this.vaultOpening = undefined; });
    return this.vaultOpening;
  }
  private vaultOpening: Promise<number> | undefined;

  private async openVault(): Promise<number> {
    if (this.vaultWindowId !== null && (await soft(() => this.c.windows.get(this.vaultWindowId!)))) return this.vaultWindowId;
    this.vaultTabs.clear();
    this.vaultLru = [];
    await this.lib.setMeta('closedVaultKeys', []); // a new Vault: what an earlier one held no longer matters
    const win = await this.createWindow({ url: this.vaultUrl, state: 'minimized' });
    this.vaultWindowId = win.id!;
    const sentinel = win.tabs?.[0];
    if (sentinel?.id !== undefined) await soft(() => this.c.tabs.update(sentinel.id!, { pinned: true }));
    return this.vaultWindowId;
  }

  /** Opens a window of the engine's own. The "expected" slot is given back if Chrome refuses. */
  private async createWindow(options: chrome.windows.CreateData): Promise<chrome.windows.Window> {
    this.expectedWindowCreates += 1;
    try {
      const win = await this.c.windows.create(options);
      if (!win?.id) throw new Error('The browser did not open a window.');
      return win;
    } catch (err) {
      this.expectedWindowCreates = Math.max(0, this.expectedWindowCreates - 1);
      throw err;
    }
  }

  private vaultTabsOf(spaceId: string): number[] {
    return [...this.vaultTabs].filter(([, e]) => e.spaceId === spaceId).map(([cid]) => cid);
  }

  /**
   * Keeps the Vault small: beyond 5 Spaces or 150 tabs, the least recently used Space's tabs are
   * closed, after checking each one is saved. Audible and keep-running tabs are never evicted.
   */
  private async enforceVaultCaps(): Promise<void> {
    const exempt = async (cid: number, e: { tabId: string }) => {
      const t = await soft(() => this.c.tabs.get(cid));
      return !!t?.audible || !!(await this.lib.get('tabs', e.tabId))?.keepRunning;
    };
    for (let guard = 0; guard < 100; guard++) {
      const counted: Array<[number, { spaceId: string; tabId: string }]> = [];
      for (const [cid, e] of this.vaultTabs) if (!(await exempt(cid, e))) counted.push([cid, e]);
      const spaces = new Set(counted.map(([, e]) => e.spaceId));
      if (spaces.size <= this.settings.vaultMaxLiveSpaces && counted.length <= this.settings.vaultMaxLiveTabs) return;
      const victim = this.vaultLru.find((id) => spaces.has(id)) ?? [...spaces][0]!;
      for (const [cid, e] of counted) {
        if (e.spaceId !== victim) continue;
        // Re-read the tab first: if it navigated since it was saved, the saved tab follows it.
        if (!(await this.syncBackgroundTab(cid))) continue; // not safely saved: leave the live tab alone
        this.vaultTabs.delete(cid);
        await soft(() => this.c.tabs.remove(cid));
      }
      if (this.vaultTabsOf(victim).length === 0) { this.vaultLru = this.vaultLru.filter((id) => id !== victim); await this.markSpaceClosed(victim); }
      else this.vaultLru = [...this.vaultLru.filter((id) => id !== victim), victim];
    }
  }

  // ------------------------------------------------------------------------------------------
  // Bringing a Space into a window, and sending one out
  // ------------------------------------------------------------------------------------------

  /** Opens saved tabs in the window. Every address passes the isRestorableUrl allowlist first. */
  private async createTabs(windowId: number, records: TabRecord[], created: number[]): Promise<Record<string, string>> {
    const map: Record<string, string> = {};
    const pinnedHere = new Map(((await soft(() => this.c.tabs.query({ windowId, pinned: true }))) ?? []).filter((t) => !this.isFixture(t)).map((t) => [strictUrlKey(this.tabUrl(t)), t.id!]));
    const byGroup = new Map<string, number[]>();
    for (const r of records) {
      // A window-scoped pin that is already pinned here is reused, not opened twice.
      const existing = r.pinned && this.settings.pinScope === 'window' ? pinnedHere.get(r.strictUrlKey) : undefined;
      if (existing !== undefined) { map[existing] = r.id; pinnedHere.delete(r.strictUrlKey); continue; }
      const t = await this.tabOp(() => this.c.tabs.create({ windowId, url: normalizeRestorableUrl(r.url), active: false, pinned: r.pinned }));
      created.push(t.id!);
      map[t.id!] = r.id;
      if (r.tabGroupId && !r.pinned) byGroup.set(r.tabGroupId, [...(byGroup.get(r.tabGroupId) ?? []), t.id!]);
    }
    for (const [groupUlid, tabIds] of byGroup) {
      const rec = await this.lib.get('tabGroups', groupUlid);
      const gid = await soft(() => this.tabOp(() => this.c.tabs.group({ tabIds: tabIds as [number, ...number[]], createProperties: { windowId } })));
      if (gid === undefined) continue;
      this.groupMap.set(gid, groupUlid);
      if (rec) await soft(() => this.c.tabGroups.update(gid, { title: rec.title, color: rec.color, collapsed: rec.collapsed }));
    }
    return map;
  }

  /**
   * Puts saved Split View pairs back together among the tabs loaded in a window. A pair whose two
   * tabs are still split (they came back from the Vault as they were) is only re-learned. Making a
   * split needs tabs.createSplit (Chrome 155+); on an older browser the two tabs simply stay side
   * by side as ordinary tabs and keep their saved pair id for later.
   */
  private async restoreSplits(tabMap: Record<string, string>, records: TabRecord[]): Promise<void> {
    const cidOf = new Map(Object.entries(tabMap).map(([cid, rid]) => [rid, Number(cid)]));
    const pairs = new Map<string, number[]>();
    for (const r of records) { const cid = cidOf.get(r.id); if (r.splitViewPairId && cid !== undefined) pairs.set(r.splitViewPairId, [...(pairs.get(r.splitViewPairId) ?? []), cid]); }
    const createSplit = (this.c.tabs as unknown as { createSplit?: (tabIds: [number, number]) => Promise<number> }).createSplit;
    for (const [pairId, cids] of pairs) {
      if (cids.length !== 2) continue;
      const [a, b] = [await soft(() => this.c.tabs.get(cids[0]!)) as Tab | undefined, await soft(() => this.c.tabs.get(cids[1]!)) as Tab | undefined];
      if (!a || !b) continue;
      if (a.splitViewId !== undefined && a.splitViewId >= 0 && a.splitViewId === b.splitViewId) { this.splitMap.set(a.splitViewId, pairId); continue; }
      if (typeof createSplit !== 'function' || a.windowId !== b.windowId || a.pinned !== b.pinned || a.groupId !== b.groupId) continue;
      // createSplit wants the two tabs next to each other.
      if (b.index !== a.index + 1) await soft(() => this.tabOp(() => this.c.tabs.move(b.id!, { index: b.index > a.index ? a.index + 1 : a.index })));
      const viewId = await soft(() => this.tabOp(() => createSplit.call(this.c.tabs, [a.id!, b.id!]))).catch(() => undefined);
      if (viewId !== undefined && viewId >= 0) this.splitMap.set(viewId, pairId);
    }
  }

  /**
   * Puts the target Space's tabs into the window: its live Vault (or parked) tabs if it has any,
   * otherwise fresh tabs from IndexedDB (a large Space loads its active tab and 15 neighbours; the
   * rest wait as "not loaded yet"). `created`, `movedIn` and `broughtIn` belong to the calling
   * switch alone (two windows can switch at once) and let it be rolled back if it fails.
   */
  private async bringIn(windowId: number, space: Space, created: number[], movedIn: number[], broughtIn: BroughtIn): Promise<{ tabMap: Record<string, string>; deferred: string[] }> {
    const records = await this.lib.tabsOf(space.id);
    // A page that was let go of (its tab changed on another device) is neither bound again nor closed here.
    const liveEntries = [...this.vaultTabs, ...this.parked].filter(([, e]) => e.spaceId === space.id && !e.detached);
    const tabMap: Record<string, string> = {};
    if (liveEntries.length) {
      const order = new Map(records.map((r, i) => [r.id, i]));
      liveEntries.sort((a, b) => (order.get(a[1].tabId) ?? 0) - (order.get(b[1].tabId) ?? 0));
      const groups = new Set<number>();
      // Where each tab is before anything moves: a whole tab group moves at once, so asking again
      // later would make its other tabs look as if they had always been here.
      const before = new Map<number, Tab | undefined>();
      for (const [cid] of liveEntries) before.set(cid, await soft(() => this.c.tabs.get(cid)));
      for (const [cid, e] of liveEntries) {
        const t = before.get(cid);
        const rec = records.find((r) => r.id === e.tabId);
        const kept = this.parked.get(cid);
        if (kept?.pin && t && t.windowId !== windowId) {
          // A pin kept in another window belongs to that window. It stays there and simply stops
          // being this Space's; the Space gets its own copy here from the saved tab.
          this.parked.delete(cid);
          continue;
        }
        if (!t || !rec) { this.vaultTabs.delete(cid); this.parked.delete(cid); if (t && !kept?.pin) await soft(() => this.c.tabs.remove(cid)); continue; }
        const inParkedGroup = !!kept && !kept.pin;
        if (inParkedGroup) await soft(() => this.c.tabs.ungroup(cid));
        if (t.windowId !== windowId || inParkedGroup) {
          if (t.groupId !== undefined && t.groupId >= 0 && !inParkedGroup) {
            if (!groups.has(t.groupId)) { groups.add(t.groupId); await this.tabOp(() => this.c.tabGroups.move(t.groupId, { windowId, index: -1 })); }
          } else await this.tabOp(() => this.c.tabs.move(cid, { windowId, index: -1 }));
          movedIn.push(cid);
          broughtIn.set(cid, { tabId: rec.id, parked: inParkedGroup, fromWindowId: t.windowId });
        }
        if (rec.pinned) await soft(() => this.c.tabs.update(cid, { pinned: true }));
        if (inParkedGroup) await soft(() => this.c.tabs.update(cid, { autoDiscardable: true }));
        this.vaultTabs.delete(cid);
        this.parked.delete(cid);
        tabMap[cid] = rec.id;
      }
    }
    // Whatever is not live any more (never loaded, closed on switch, or evicted from the Vault)
    // is opened from the saved copy; a large remainder loads around the active tab only.
    const live = new Set(Object.values(tabMap));
    const restorable = records.filter((r) => !live.has(r.id) && isRestorableUrl(r.url, { extensionOrigin: this.origin }));
    const { load } = pickMaterialized(restorable.map((r) => ({ id: r.id, tabGroupId: r.pinned ? undefined : r.tabGroupId, splitViewPairId: r.splitViewPairId })), space.activeTabId, this.settings.lazyThreshold, LAZY_MATERIALIZE_NEIGHBORS);
    const loadSet = new Set(load);
    const hadLive = live.size > 0;
    Object.assign(tabMap, await this.createTabs(windowId, restorable.filter((r) => loadSet.has(r.id)), created));
    const have = new Set(Object.values(tabMap));
    if (hadLive && have.size > live.size) {
      // Live and reopened tabs were mixed: put them back in the Space's saved order.
      const cidOf = new Map(Object.entries(tabMap).map(([cid, rid]) => [rid, Number(cid)]));
      for (const r of records) { const cid = cidOf.get(r.id); if (cid !== undefined && !r.pinned && !r.tabGroupId) await soft(() => this.tabOp(() => this.c.tabs.move(cid, { index: -1 }))); }
    }
    await this.restoreSplits(tabMap, records);
    return { tabMap, deferred: records.filter((r) => !have.has(r.id)).map((r) => r.id) };
  }

  /** Vault mode: move the outgoing Space's tabs (whole tab groups at a time) into the Vault window. */
  private async sendToVault(b: Binding, tabs: Tab[], movedOut: number[]): Promise<void> {
    const vaultId = await this.ensureVault();
    const groups = new Set<number>();
    for (const t of tabs) {
      const rid = b.tabMap[t.id!];
      if (!rid) continue; // a tab the person opened mid-switch stays and joins the new Space
      if (t.groupId !== undefined && t.groupId >= 0) {
        if (!groups.has(t.groupId)) { groups.add(t.groupId); await this.tabOp(() => this.c.tabGroups.move(t.groupId, { windowId: vaultId, index: -1 })); }
      } else await this.tabOp(() => this.c.tabs.move(t.id!, { windowId: vaultId, index: -1 }));
      movedOut.push(t.id!);
      this.vaultTabs.set(t.id!, { spaceId: b.spaceId, tabId: rid });
    }
    this.vaultLru = [...this.vaultLru.filter((id) => id !== b.spaceId), b.spaceId];
  }

  /** Close mode: the outgoing tabs that will be closed (not parked) and cannot be saved, because their address is too long to store. */
  private async unsaveableOnClose(b: Binding, tabs: Tab[]): Promise<number> {
    let n = 0;
    for (const t of tabs) {
      const rid = b.tabMap[t.id!];
      if (!rid || this.tabUrl(t).length <= MAX_URL_LENGTH) continue;
      if (!t.audible && !(await this.lib.get('tabs', rid))?.keepRunning) n += 1;
    }
    return n;
  }

  /**
   * Close mode: audible and keep-running tabs are parked in one collapsed tab group (protected
   * from Memory Saver); every other outgoing tab is closed, after re-reading its address so a page
   * the person just navigated is saved as it is now. If even one of them cannot be saved, nothing
   * is closed and the switch fails (and is rolled back): a page is never left behind in the wrong
   * Space's window, and never closed unsaved.
   */
  private async closeOut(b: Binding, tabs: Tab[]): Promise<void> {
    const park: Array<[number, string]> = [];
    const close: Array<[number, string]> = [];
    for (const t of tabs) {
      const rid = b.tabMap[t.id!];
      if (!rid) continue;
      const rec = await this.lib.get('tabs', rid);
      if (t.audible || rec?.keepRunning) park.push([t.id!, rid]); else close.push([t.id!, rid]);
    }
    let unsaved = 0;
    const closable: number[] = [];
    for (const [cid, tabId] of close) {
      const t = await soft(() => this.c.tabs.get(cid));
      if (!t) continue; // the person closed it in the meantime
      if (this.tabUrl(t).length > MAX_URL_LENGTH) { unsaved += 1; continue; }
      // A tab whose saved tab is gone stays open: the save after the switch takes it into the Space being opened.
      if (await this.syncBackgroundTab(cid, t, { tabId })) closable.push(cid);
    }
    if (unsaved) throw new RpcError('PARTIAL', `${unsaved} page${unsaved === 1 ? ' has' : 's have'} an address too long for Tabla to save, so the switch was undone. Close ${unsaved === 1 ? 'it' : 'them'} first, or switch with "Keep tabs alive in a hidden window".`);
    await this.park(b.windowId, b.spaceId, park);
    const failed = await this.removeTabs(closable);
    if (failed.length) throw new RpcError('PARTIAL', `${failed.length} tabs could not be closed.`);
  }

  /** Puts tabs of a Space that is not shown into one collapsed, marked tab group and registers them. */
  private async park(windowId: number, spaceId: string, entries: Array<[number, string]>): Promise<void> {
    if (entries.length === 0) return;
    for (const [cid] of entries) await soft(() => this.c.tabs.update(cid, { pinned: false }));
    const gid = await soft(() => this.tabOp(() => this.c.tabs.group({ tabIds: entries.map(([cid]) => cid) as [number, ...number[]], createProperties: { windowId } })));
    const space = await this.lib.get('spaces', spaceId);
    if (gid !== undefined) await soft(() => this.c.tabGroups.update(gid, { title: `${space?.title ?? 'Space'}${PARKED_GROUP_MARKER}`, collapsed: true, color: 'grey' }));
    for (const [cid, rid] of entries) { await soft(() => this.c.tabs.update(cid, { autoDiscardable: false })); this.parked.set(cid, { spaceId, tabId: rid }); }
    await soft(() => this.c.alarms.create(ALARM.parkedGrace, { periodInMinutes: 1 }));
  }

  /** Parked tabs that have been silent for 5 minutes (and are not keep-running) are let go. */
  private async sweepParked(): Promise<void> {
    const now = this.now();
    for (const [cid, e] of [...this.parked]) {
      const t = await soft(() => this.c.tabs.get(cid));
      const rec = await this.lib.get('tabs', e.tabId);
      if (!t) { this.parked.delete(cid); continue; }
      if (e.pin || t.audible || rec?.keepRunning) { e.quietSince = undefined; continue; }
      e.quietSince ??= now;
      if (now - e.quietSince >= PARKED_SOUND_GRACE_MIN * 60_000 && (await this.syncBackgroundTab(cid, t))) { this.parked.delete(cid); await soft(() => this.c.tabs.remove(cid)); }
    }
    if (this.parked.size === 0) await soft(() => this.c.alarms.clear(ALARM.parkedGrace));
    await this.persistRuntime();
  }

  // ------------------------------------------------------------------------------------------
  // Switch
  // ------------------------------------------------------------------------------------------

  async switchSpace(windowId: number, targetSpaceId: string, openInNewWindow = false): Promise<{ windowId: number }> {
    if (this.restoring) throw new RpcError('RECOVERING', 'Tabla is restoring your windows. Try again in a moment.');
    // Two windows asking for the same Space queue up here: the first opens it, the second then
    // finds it open and is sent to that window. One Space is only ever open in one window.
    return this.p.locks.request(LOCK.space(targetSpaceId), () => this.withWindow(windowId, async () => {
      // Incognito, popup and app windows are never tracked, so nothing may be switched from one.
      if (!this.isManageable(await soft(() => this.c.windows.get(windowId)))) throw new RpcError('BAD_REQUEST', 'Tabla does not manage this kind of window.');
      const target = await this.lib.get('spaces', targetSpaceId);
      if (!target || target.state === 2) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
      const focusOwner = async (): Promise<{ windowId: number } | undefined> => {
        // Already open somewhere: go to that window, after checking the window is really still there.
        const other = this.windowOfSpace(targetSpaceId);
        if (other === undefined) return undefined;
        if (other === windowId) return { windowId };
        if (await soft(() => this.c.windows.get(other))) { await soft(() => this.c.windows.update(other, { focused: true })); return { windowId: other }; }
        await this.finalizeWindowClosed(other);
        return undefined;
      };
      const open = await focusOwner();
      if (open) return open;
      let cur = this.bindings.get(windowId);
      if (!cur) {
        // An unmanaged or not-yet-tracked window: capture it as an unnamed session so nothing in it is lost.
        this.unmanaged.delete(windowId);
        this.pendingClass.delete(windowId);
        cur = await this.captureWindow(windowId);
      }
      const curSpace = cur ? await this.lib.get('spaces', cur.spaceId) : undefined;
      // An unnamed session is never displaced: the target opens beside it in a new window.
      const newWindow = openInNewWindow || !!curSpace?.isTemporary;
      const vaultMode = this.settings.switchMode === 'vault';
      if (cur && !newWindow && !vaultMode) {
        // Close-on-switch closes the outgoing tabs. Refuse now, before anything moves, if one of them cannot be saved.
        const keepPins = this.settings.pinScope === 'window';
        const outgoing = ((await this.getWindow(windowId))?.tabs ?? []).filter((t) => !this.isFixture(t, cur!.spaceId) && !(keepPins && t.pinned));
        const n = await this.unsaveableOnClose(cur, outgoing);
        if (n) throw new RpcError('PARTIAL', `${n} page${n === 1 ? ' has' : 's have'} an address too long for Tabla to save. Close ${n === 1 ? 'it' : 'them'} first, or switch with "Keep tabs alive in a hidden window".`);
      }
      // The target Space is reserved, and the switch logged, in one step before the browser is
      // touched. From here until the switch ends no other window can claim the Space.
      const row: WalRow = { opId: ulid(this.now()), op: newWindow ? 'open-window' : 'switch', ...(newWindow ? {} : { windowId, fromSpaceId: cur?.spaceId }), toSpaceId: target.id, status: 'pending', createdAt: this.now() };
      if (!(await this.reserveSpace(target.id, row))) {
        // A reopened window took the Space while this window was being captured.
        const winner = await focusOwner();
        if (winner) return winner;
        throw new RpcError('BUSY', `${target.title} is being opened in another window. Try again in a moment.`);
      }
      try {
        return { windowId: newWindow ? await this.openInNewWindow(target, row) : await this.swap(windowId, cur, target, row) };
      } finally {
        this.releaseSpace(target.id, row.opId);
      }
    }));
  }

  /** Turns an unbound window that shows real pages into a tracked unnamed session. */
  private async captureWindow(windowId: number): Promise<Binding | undefined> {
    const win = await this.getWindow(windowId);
    if (!this.isManageable(win)) return undefined;
    const real = (win.tabs ?? []).filter((t) => !this.isFixture(t) && isRealWebsite(this.tabUrl(t)));
    if (real.length === 0) return undefined;
    const { result: space } = await this.lib.commit((w) => w.create('spaces', this.lib.spaceFields(this.now(), { title: smartSessionTitle(real.map((t) => this.tabUrl(t))), isTemporary: true })));
    const b = await this.bind(windowId, space.id);
    await this.ensureHomeTab(windowId);
    await this.saveWindow(windowId, 'capture', true);
    return b;
  }

  /** Opens the (reserved) target Space in a window of its own. If that fails, everything it brought in goes back. */
  private async openInNewWindow(target: Space, row: WalRow): Promise<number> {
    const home = this.settings.hostMode === 'homeTab';
    const win = await this.createWindow({ ...(home ? { url: this.homeUrl } : {}), focused: true });
    const windowId = win.id!;
    this.engineWindows.add(windowId);
    const first = win.tabs?.[0];
    if (home && first?.id !== undefined) { await soft(() => this.c.tabs.update(first.id!, { pinned: true })); this.homeTabIds.set(windowId, first.id); }
    return this.withWindow(windowId, async () => {
      const created: number[] = [];
      const movedIn: number[] = [];
      const broughtIn: BroughtIn = new Map();
      this.fences.add(windowId);
      try {
        const { tabMap, deferred } = await this.bringIn(windowId, target, created, movedIn, broughtIn);
        await this.lib.db.put('wal', { ...row, windowId, createdTabIds: created, movedInTabIds: movedIn });
        await this.bind(windowId, target.id, tabMap, deferred);
        if (!home && first?.id !== undefined && Object.keys(tabMap).length > 0) await soft(() => this.c.tabs.remove(first.id!));
        await this.activate(windowId, target, tabMap);
        this.vaultLru = this.vaultLru.filter((id) => id !== target.id);
        await this.persistRuntime();
        await this.p.clock.sleep(SWITCH_FENCE_SETTLE_MS);
      } catch (err) {
        if (!SHUTDOWN_ERROR.test(String((err as Error)?.message ?? err))) {
          // Undo what was brought in, then take the half-made window away again.
          this.bindings.delete(windowId);
          await this.returnBroughtIn(windowId, target, created, movedIn, broughtIn);
          await this.persistRuntime();
          // The window goes too, unless a tab that is kept running had to stay parked in it.
          const holdsParked = ((await this.getWindow(windowId))?.tabs ?? []).some((t) => this.parked.has(t.id!));
          if (!holdsParked) { this.expectedWindowCloses.add(windowId); await soft(() => this.c.windows.remove(windowId)); }
          await this.lib.db.put('wal', { ...row, windowId, status: 'partial', note: String((err as Error)?.message ?? err) });
          await this.emit();
        }
        if (err instanceof RpcError) throw err;
        throw new RpcError('PARTIAL', `${target.title} could not be opened. Nothing was lost: its tabs are where they were.`);
      } finally {
        this.fences.delete(windowId);
        this.engineWindows.delete(windowId);
      }
      await this.saveWindow(windowId, 'switch', true);
      await this.lib.db.put('wal', { ...row, windowId, status: 'committed' });
      await this.emit({ message: `Opened ${target.title} in a new window` });
      return windowId;
    });
  }

  private async activate(windowId: number, space: Space, tabMap: Record<string, string>): Promise<void> {
    const entry = Object.entries(tabMap).find(([, rid]) => rid === space.activeTabId) ?? Object.entries(tabMap)[0];
    if (entry) await soft(() => this.c.tabs.update(Number(entry[0]), { active: true }));
    else if (this.homeTabIds.has(windowId)) await soft(() => this.c.tabs.update(this.homeTabIds.get(windowId)!, { active: true }));
  }

  /**
   * The fenced switch inside one window, to a Space this switch has reserved. Order matters for
   * safety: save the outgoing Space first, bring the target's tabs in, and only then send the old
   * tabs out, so the window is never empty and nothing is closed before its replacement exists. On
   * failure everything moved is put back.
   */
  private async swap(windowId: number, cur: Binding | undefined, target: Space, row: WalRow): Promise<number> {
    this.epochs.set(windowId, (this.epochs.get(windowId) ?? 0) + 1);
    this.fences.add(windowId);
    const created: number[] = [];
    const movedIn: number[] = [];
    const movedOut: number[] = [];
    const broughtIn: BroughtIn = new Map();
    const vaultMode = this.settings.switchMode === 'vault';
    try {
      if (cur) { await this.saveWindow(windowId, 'switch', true, { ignoreFence: true }); }
      const before = (await this.getWindow(windowId))?.tabs ?? [];
      const keepPins = this.settings.pinScope === 'window';
      const outgoing = cur ? before.filter((t) => !this.isFixture(t, cur.spaceId) && !(keepPins && t.pinned) && cur.tabMap[t.id!] !== undefined) : [];
      const { tabMap, deferred } = await this.bringIn(windowId, target, created, movedIn, broughtIn);
      await this.lib.db.put('wal', { ...row, createdTabIds: created, movedInTabIds: movedIn });
      if (cur) {
        // Window-scoped pins stay where they are. They still belong to the Space they were saved in,
        // so they are registered as that Space's tabs and are not copied into the target Space.
        // A pin the target Space took over (same page, see createTabs) is the target's now, not a parked one.
        for (const t of before) if (keepPins && t.pinned && cur.tabMap[t.id!] !== undefined && tabMap[t.id!] === undefined) this.parked.set(t.id!, { spaceId: cur.spaceId, tabId: cur.tabMap[t.id!]!, pin: true });
        await this.ensureAnchor(windowId, outgoing.map((t) => t.id!));
        if (vaultMode) await this.sendToVault(cur, outgoing, movedOut);
        else await this.closeOut(cur, outgoing);
      }
      this.bindings.delete(windowId);
      await this.bind(windowId, target.id, tabMap, deferred);
      if (cur && !vaultMode) await this.markSpaceClosed(cur.spaceId);
      this.vaultLru = this.vaultLru.filter((id) => id !== target.id);
      await this.enforceVaultCaps();
      await this.ensureHomeTab(windowId);
      await this.activate(windowId, target, tabMap);
      await this.persistRuntime();
      await this.p.clock.sleep(SWITCH_FENCE_SETTLE_MS);
      this.fences.delete(windowId);
      // Anything the person opened during the switch is picked up here and joins the target Space.
      await this.saveWindow(windowId, 'switch', true);
      await this.lib.db.put('wal', { ...row, status: 'committed' });
      await this.sweepVaultStrays();
      await this.emit({ message: `Switched to ${target.title}`, ...(cur ? { switchBack: { windowId, spaceId: cur.spaceId } } : {}) } as UndoToast);
      return windowId;
    } catch (err) {
      if (SHUTDOWN_ERROR.test(String((err as Error)?.message ?? err))) {
        // The browser is quitting. Touch nothing more: the log stays pending and the next start
        // recovers from it (missing pages become not-loaded tabs, nothing is deleted).
        this.fences.delete(windowId);
        throw new RpcError('PARTIAL', 'The browser is closing. Nothing was lost.');
      }
      await this.rollbackSwap(windowId, cur, target, created, movedIn, movedOut, broughtIn);
      await this.lib.db.put('wal', { ...row, status: 'partial', note: String((err as Error)?.message ?? err) });
      this.fences.delete(windowId);
      await this.saveWindow(windowId, 'partial-recovery', true);
      await this.emit();
      if (err instanceof RpcError) throw err;
      throw new RpcError('PARTIAL', 'The switch did not finish. Nothing was lost: your tabs are back where they were.');
    }
  }

  /** Each tab a failed switch brought into the window goes back where it came from: the Vault, or its parked group. */
  private async returnBroughtIn(windowId: number, target: Space, created: number[], movedIn: number[], broughtIn: BroughtIn): Promise<void> {
    await soft(() => this.removeTabs(created));
    const fromVault = movedIn.filter((cid) => broughtIn.get(cid) && !broughtIn.get(cid)!.parked);
    const fromParked = movedIn.filter((cid) => broughtIn.get(cid)?.parked);
    if (fromVault.length) {
      const vaultId = await soft(() => this.ensureVault());
      for (const cid of fromVault) {
        const t = await soft(() => this.c.tabs.get(cid));
        const ok = vaultId !== undefined && t && (await soft(() => this.c.tabs.move(cid, { windowId: vaultId, index: -1 })).catch(() => undefined));
        if (ok) this.vaultTabs.set(cid, { spaceId: target.id, tabId: broughtIn.get(cid)!.tabId });
      }
    }
    // A parked tab goes back to the window its group was in, when that window is still there.
    const byWindow = new Map<number, Array<[number, string]>>();
    for (const cid of fromParked) {
      const from = broughtIn.get(cid)!;
      let home = windowId;
      if (from.fromWindowId !== windowId && (await soft(() => this.c.windows.get(from.fromWindowId))) && (await soft(() => this.c.tabs.move(cid, { windowId: from.fromWindowId, index: -1 })).catch(() => undefined))) home = from.fromWindowId;
      byWindow.set(home, [...(byWindow.get(home) ?? []), [cid, from.tabId]]);
    }
    for (const [home, entries] of byWindow) await soft(() => this.park(home, target.id, entries));
  }

  /** PartialRecovery: undo what the failed switch had done so far, without deleting any saved tab. */
  private async rollbackSwap(windowId: number, cur: Binding | undefined, target: Space, created: number[], movedIn: number[], movedOut: number[], broughtIn: BroughtIn): Promise<void> {
    await this.returnBroughtIn(windowId, target, created, movedIn, broughtIn);
    if (cur) {
      for (const cid of movedOut) {
        this.vaultTabs.delete(cid);
        const back = await soft(() => this.c.tabs.move(cid, { windowId, index: -1 })).catch(() => undefined);
        if (!back) {
          // It could not come back: keep its saved tab as "not loaded yet" rather than drop it.
          const rid = cur.tabMap[cid];
          if (rid) cur.deferredTabIds = [...new Set([...cur.deferredTabIds, rid])];
          delete cur.tabMap[cid];
          await soft(() => this.c.tabs.remove(cid));
        }
      }
      // Close mode may already have closed some outgoing tabs: their saved tabs stay, as "not loaded yet".
      const here = new Set((((await this.getWindow(windowId))?.tabs) ?? []).map((t) => String(t.id)));
      for (const [cid, rid] of Object.entries(cur.tabMap)) {
        if (here.has(cid)) continue;
        delete cur.tabMap[cid];
        cur.deferredTabIds = [...new Set([...cur.deferredTabIds, rid])];
      }
      this.bindings.set(windowId, cur);
    }
    await this.persistRuntime();
  }

  // ------------------------------------------------------------------------------------------
  // Closing, adopting, creating
  // ------------------------------------------------------------------------------------------

  /** "Close space" pauses it: the window or Vault tabs go away, every saved tab stays. */
  async closeSpace(spaceId: string, opts: { alreadySaved?: boolean } = {}): Promise<void> {
    // During a restart nothing can be saved yet, so closing a window now could drop what is in it.
    if (this.restoring) throw new RpcError('RECOVERING', 'Tabla is restoring your windows. Try again in a moment.');
    const windowId = this.windowOfSpace(spaceId);
    if (windowId === undefined) {
      const ids = [...this.vaultTabsOf(spaceId), ...[...this.parked].filter(([, e]) => e.spaceId === spaceId).map(([cid]) => cid)];
      for (const cid of ids) {
        const e = this.vaultTabs.get(cid) ?? this.parked.get(cid);
        if (this.parked.get(cid)?.pin) { this.parked.delete(cid); continue; } // a pin stays in the person's window
        if (e && (await this.syncBackgroundTab(cid))) { this.vaultTabs.delete(cid); this.parked.delete(cid); await soft(() => this.c.tabs.remove(cid)); }
      }
      this.vaultLru = this.vaultLru.filter((id) => id !== spaceId);
      await this.markSpaceClosed(spaceId);
      await this.persistRuntime();
      return;
    }
    await this.withWindow(windowId, async () => {
      // `alreadySaved`: the caller (archive, delete) saved the window and checked its pages itself.
      if (!opts.alreadySaved) {
        await this.saveWindow(windowId, 'close-space', true);
        await this.refuseUnsaveable(windowId, spaceId);
      }
      const others = (await this.normalWindows()).filter((w) => w.id !== windowId);
      const b = this.bindings.get(windowId);
      if (!b || b.spaceId !== spaceId) return; // closed or switched by something else in the meantime
      if (others.length > 0) {
        this.expectedWindowCloses.add(windowId);
        await this.finalizeWindowClosed(windowId);
        await soft(() => this.c.windows.remove(windowId));
        return;
      }
      // The last window: closing it would quit the browser, so empty it instead.
      this.engineWindows.add(windowId);
      this.bindings.delete(windowId);
      await this.markSpaceClosed(spaceId);
      const tabs = ((await this.getWindow(windowId))?.tabs ?? []).filter((t) => b.tabMap[t.id!] !== undefined);
      await this.ensureAnchor(windowId, tabs.map((t) => t.id!));
      await this.removeTabs(tabs.map((t) => t.id!));
      this.engineWindows.delete(windowId);
      await this.persistRuntime();
    });
  }

  /** Closing must not destroy the only copy of a page: one whose address is too long to save keeps the Space open. */
  private async refuseUnsaveable(windowId: number, spaceId: string): Promise<void> {
    const unsaveable = ((await this.getWindow(windowId))?.tabs ?? []).filter((t) => !this.isFixture(t, spaceId) && this.tabUrl(t).length > MAX_URL_LENGTH).length;
    if (unsaveable) throw new RpcError('PARTIAL', `${unsaveable} page${unsaveable === 1 ? ' has' : 's have'} an address too long for Tabla to save. Close ${unsaveable === 1 ? 'it' : 'them'} first, or keep this space open.`);
  }

  /**
   * Saves every open window ahead of a confirmed, destructive change, without losing track of the
   * revision the person confirmed against. Each save checks, inside the commit lock, that the
   * library is still at the revision the previous step left; the returned revision is what the
   * destructive commit itself must find. A change from anywhere else in between is therefore
   * caught before anything is closed or removed.
   */
  private async saveGuarded(windowIds: number[], reason: string, expected: string | undefined, strict = false): Promise<string | undefined> {
    let seen = expected;
    for (const windowId of windowIds) {
      const saved = await this.withWindow(windowId, () => this.saveWindow(windowId, reason, true, { guard: () => this.guard(seen) }));
      if (seen === undefined || !saved) continue;
      // `strict`: the revision was approved by someone who was not looking at this browser (a change
      // approved in the Mac app). If saving what is on screen changed the library, a page went
      // somewhere else after the approval: what would be closed or moved is no longer what was
      // approved. The save stands, the change is refused, and a new approval is asked for.
      if (strict && saved.hlc !== seen) throw new RpcError('STALE', 'Your tabs changed after this was approved. Ask again.');
      seen = saved.hlc;
    }
    return seen;
  }

  async adoptWindow(windowId: number, title?: string, color?: Space['color'], groupId?: string): Promise<{ spaceId: string; batchId?: string }> {
    return this.withWindow(windowId, async () => {
      const existing = this.bindings.get(windowId);
      const win = await this.getWindow(windowId);
      if (!this.isManageable(win)) throw new RpcError('NOT_FOUND', 'That window is no longer open.');
      const urls = (win.tabs ?? []).filter((t) => !this.isFixture(t)).map((t) => this.tabUrl(t));
      const { result: space, batchId } = await this.lib.commit(async (w) => {
        const cur = existing ? await w.get('spaces', existing.spaceId) : undefined;
        if (cur) return w.patch('spaces', cur, { isTemporary: false, ...(title ? { title } : {}), ...(color ? { color } : {}) });
        return w.create('spaces', this.lib.spaceFields(this.now(), { title: title?.trim() || smartSessionTitle(urls), color: color ?? 'blue', groupId }));
      }, { undoLabel: 'Adopt window as a space', windowContext: windowId });
      if (!existing) await this.bind(windowId, space.id);
      await this.ensureHomeTab(windowId);
      await this.saveWindow(windowId, 'adopt', true);
      // The tabs saved by this adoption belong to its undo record, so undoing removes exactly them.
      if (batchId && !existing) await this.lib.appendUndoOps(batchId, (await this.lib.tabsOf(space.id)).map((t) => ({ store: 'tabs' as const, id: t.id, pre: null, post: t as unknown as Record<string, unknown> })));
      this.backupIfDue(); // the first saved Space gets its first backup right away
      return { spaceId: space.id, batchId };
    });
  }

  // ------------------------------------------------------------------------------------------
  // Keeping live tabs in step with library edits (move, close, undo, restore)
  // ------------------------------------------------------------------------------------------

  /**
   * After the library changed under an open Space: close browser tabs whose saved tab is gone or
   * moved away, and open saved tabs that have no browser tab (a few at once; more stay not-loaded).
   */
  async syncLive(spaceId: string, openAll = false, reconcileContent = false, onlyLetGo = false): Promise<void> {
    const windowId = this.windowOfSpace(spaceId);
    const records = await this.lib.tabsOf(spaceId);
    const alive = new Set(records.map((r) => r.id));
    if (windowId === undefined) {
      for (const [cid, e] of [...this.vaultTabs, ...this.parked]) {
        if (e.spaceId !== spaceId || alive.has(e.tabId)) continue;
        const pin = this.parked.get(cid)?.pin;
        this.vaultTabs.delete(cid);
        this.parked.delete(cid);
        if (!pin) await soft(() => this.c.tabs.remove(cid));
      }
      return;
    }
    let stuck = 0;
    await this.fenced(windowId, async () => {
      const b = this.bindings.get(windowId);
      if (!b) return;
      if (reconcileContent) {
        // The library changed what a tab should show (a restore). The page on screen is not thrown
        // away: it is let go of here (the next save keeps it as a tab of its own) and the restored
        // address opens beside it.
        const byId = new Map(records.map((r) => [r.id, r]));
        for (const [cid, rid] of Object.entries(b.tabMap)) {
          const t = await soft(() => this.c.tabs.get(Number(cid)));
          const rec = byId.get(rid);
          if (t && rec && strictUrlKey(this.tabUrl(t)) !== rec.strictUrlKey) delete b.tabMap[cid];
        }
      }
      const gone = Object.entries(b.tabMap).filter(([, rid]) => !alive.has(rid));
      const closing: number[] = [];
      // Moving or closing every tab would close the window: leave one tab behind first.
      await this.ensureAnchor(windowId, gone.map(([cid]) => Number(cid)));
      for (const [cid, rid] of gone) {
        delete b.tabMap[cid];
        const rec = await this.lib.get('tabs', rid);
        const dest = rec && rec.state === 0 ? this.bindings.get(this.windowOfSpace(rec.spaceId) ?? -1) : undefined;
        if (dest) {
          // Moved to a Space that is open in another window: move the live tab there too.
          const moved = await soft(() => this.tabOp(() => this.c.tabs.move(Number(cid), { windowId: dest.windowId, index: -1 })));
          if (moved) { dest.tabMap[cid] = rid; continue; }
        }
        closing.push(Number(cid));
      }
      const ridOf = new Map(gone.map(([cid, rid]) => [Number(cid), rid]));
      const failed = await this.removeTabs(closing);
      if (failed.length) {
        // A tab that would not close is still on screen: its saved tab comes back so the two agree.
        await this.lib.commit(async (w) => { for (const cid of failed) { const rec = await w.get('tabs', ridOf.get(cid)!); if (rec && rec.spaceId === spaceId) { w.patch('tabs', rec, { state: 0 }); b.tabMap[cid] = rec.id; alive.add(rec.id); } } });
        stuck = failed.length;
      }
      // `onlyLetGo`: the first of two passes over several Spaces (see syncMany). Nothing is opened yet.
      if (onlyLetGo && !stuck) { await this.persistRuntime(); return; }
      const mapped = new Set(Object.values(b.tabMap));
      const skip = new Set([...b.deferredTabIds, ...(b.heldRemovals ?? [])]);
      const missing = records.filter((r) => !mapped.has(r.id) && !skip.has(r.id));
      const openable = missing.filter((r) => isRestorableUrl(r.url, { extensionOrigin: this.origin }));
      if (openAll || openable.length <= SYNC_OPEN_MAX) Object.assign(b.tabMap, await this.createTabs(windowId, openable, []));
      const now = new Set(Object.values(b.tabMap));
      b.deferredTabIds = [...new Set([...b.deferredTabIds.filter((id) => alive.has(id)), ...missing.filter((r) => !now.has(r.id)).map((r) => r.id)])];
      await this.persistRuntime();
    });
    if (stuck) { await this.emit(); throw new RpcError('PARTIAL', `${stuck} tab${stuck === 1 ? '' : 's'} could not be closed and ${stuck === 1 ? 'is' : 'are'} still saved. Try again.`); }
  }

  /**
   * Several Spaces changed in one commit. First every window lets go of the tabs that left it (a
   * tab moved to another open Space is moved there, live); only then does each open what it still
   * lacks. In one pass, a window visited early would open a fresh copy of a tab whose live page was
   * about to be moved in from a window visited later, and the Space would show it twice.
   */
  private async syncMany(spaceIds: Iterable<string>): Promise<void> {
    const ids = [...new Set(spaceIds)];
    if (ids.length < 2) { for (const id of ids) await this.syncLive(id); return; }
    let both = async () => {
      // A failure in one Space (a tab that would not close) does not stop the others from being
      // brought in line: a window left half done would be saved with its incoming tabs missing, and
      // they would be taken for closed. The failure is reported once every Space has had both passes.
      let failure: unknown;
      for (const onlyLetGo of [true, false]) for (const id of ids) {
        try { await this.syncLive(id, false, false, onlyLetGo); } catch (err) { failure ??= err; }
      }
      if (failure) throw failure;
    };
    // Every window involved stays fenced across both passes: a save between them would find the
    // tabs still to be opened missing from their window and take them for closed.
    for (const id of ids) {
      const windowId = this.windowOfSpace(id);
      if (windowId === undefined) continue;
      const inner = both;
      both = () => this.fenced(windowId, inner);
    }
    await both();
  }

  /** `origin` is `user` only when a person closed these tabs in Tabla; the shrink guard's own removal is the engine's. */
  private async closeTabs(spaceId: string, tabIds: string[], label: string, origin: CommitOrigin = 'engine'): Promise<string | undefined> {
    const { batchId } = await this.lib.commit(async (w) => {
      for (const id of tabIds) { const r = await w.get('tabs', id); if (r && r.spaceId === spaceId && r.state === 0) w.patch('tabs', r, { state: 2 }); }
    }, { undoLabel: label, origin });
    const b = this.bindings.get(this.windowOfSpace(spaceId) ?? -1);
    if (b) b.deferredTabIds = b.deferredTabIds.filter((id) => !tabIds.includes(id));
    await this.syncLive(spaceId);
    return batchId;
  }

  private async moveTabs(tabIds: string[], fromSpaceId: string, toSpaceId: string, copy = false, toIndex?: number): Promise<string | undefined> {
    if (fromSpaceId === toSpaceId) return undefined;
    const to = await this.lib.get('spaces', toSpaceId);
    if (!to || to.state === 2) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
    const wins = [this.windowOfSpace(fromSpaceId), this.windowOfSpace(toSpaceId)].filter((x): x is number => x !== undefined);
    return this.withWindows(wins, () => this.moveTabsLocked(tabIds, fromSpaceId, toSpaceId, to, copy, wins, toIndex));
  }

  /** `toIndex` is the position among the target Space's tabs where the moved tabs should start; left out, they go to the end. */
  private async moveTabsLocked(tabIds: string[], fromSpaceId: string, toSpaceId: string, to: Space, copy: boolean, wins: number[], toIndex?: number): Promise<string | undefined> {
    // Save what is on screen first, so a page that navigated a moment ago moves as it is now.
    for (const windowId of wins) await this.saveWindow(windowId, 'move', true);
    for (const [cid, e] of [...this.vaultTabs, ...this.parked]) if (e.spaceId === fromSpaceId) await this.syncBackgroundTab(cid);
    const { batchId } = await this.lib.commit(async (w) => {
      const dest = await this.lib.tabsOf(toSpaceId);
      const at = toIndex === undefined ? dest.length : Math.min(toIndex, dest.length);
      const arriving: TabRecord[] = [];
      for (const id of tabIds) {
        const r = await w.get('tabs', id);
        if (!r || r.spaceId !== fromSpaceId || r.state !== 0) continue;
        arriving.push(copy
          ? w.create('tabs', this.lib.tabFields(this.now(), toSpaceId, { url: r.url, title: r.title, order: at, favIconUrl: r.favIconUrl, importedFrom: r.importedFrom }))
          : w.patch('tabs', r, { spaceId: toSpaceId, tabGroupId: undefined, splitViewPairId: undefined, pinned: false }));
      }
      if (toIndex === undefined) {
        // At the end: after the highest order in use (orders can have gaps where tabs were closed).
        const base = dest.reduce((max, r) => Math.max(max, r.order + 1), 0);
        arriving.forEach((r, i) => w.patch('tabs', r, { order: base + i }));
      } else {
        // In the middle: one fresh order for the whole target Space, with the arrivals in their place.
        [...dest.slice(0, at), ...arriving, ...dest.slice(at)].forEach((r, i) => w.patch('tabs', r, { order: i }));
      }
    }, { undoLabel: `${copy ? 'Copy' : 'Move'} ${tabIds.length} tab${tabIds.length === 1 ? '' : 's'} to ${to.title}`, origin: 'user' });
    const fromB = this.bindings.get(this.windowOfSpace(fromSpaceId) ?? -1);
    if (fromB && !copy) fromB.deferredTabIds = fromB.deferredTabIds.filter((id) => !tabIds.includes(id));
    await this.syncMany([fromSpaceId, toSpaceId]);
    // A live tab arrives at the end of the target window: put it where it was dropped.
    if (toIndex !== undefined) await this.applyOrder(toSpaceId);
    return batchId;
  }

  /** Reorders a Space's tabs to `orderedIds` (tabs not named keep their place after them; pinned tabs stay in front). */
  private async reorderTabs(spaceId: string, orderedIds: string[]): Promise<string | undefined> {
    const windowId = this.windowOfSpace(spaceId);
    const run = async () => {
      if (windowId !== undefined) await this.saveWindow(windowId, 'reorder', true);
      const { batchId } = await this.lib.commit(async (w) => {
        const records = await this.lib.tabsOf(spaceId);
        const byId = new Map(records.map((r) => [r.id, r]));
        const named = [...new Set(orderedIds)].map((id) => byId.get(id)).filter((r): r is TabRecord => !!r);
        const rest = records.filter((r) => !named.includes(r));
        const next = [...named, ...rest];
        // The browser keeps pinned tabs at the front of a window; the saved order says the same.
        const order = [...next.filter((r) => r.pinned), ...next.filter((r) => !r.pinned)];
        order.forEach((r, i) => w.patch('tabs', r, { order: i }));
      }, { undoLabel: 'Reorder tabs' });
      await this.applyOrder(spaceId);
      if (windowId !== undefined) await this.saveWindow(windowId, 'reorder', true);
      return batchId;
    };
    return windowId === undefined ? run() : this.withWindow(windowId, run);
  }

  /** Moves a browser tab (the "current tab" of a shortcut) into a Space, saving it first if needed. */
  private async moveChromeTab(chromeTabId: number, toSpaceId: string, copy = false): Promise<string | undefined> {
    const tab = await soft(() => this.c.tabs.get(chromeTabId));
    if (!tab || this.isFixture(tab)) throw new RpcError('NOT_FOUND', 'That tab is no longer open.');
    let b = this.bindings.get(tab.windowId);
    if (!b) b = await this.withWindow(tab.windowId, () => this.captureWindow(tab.windowId));
    if (!b) throw new RpcError('NOT_FOUND', 'That tab cannot be moved.');
    await this.saveWindow(tab.windowId, 'quick-move', true);
    const rid = b.tabMap[chromeTabId];
    if (!rid) throw new RpcError('NOT_FOUND', 'That tab cannot be moved.');
    return this.moveTabs([rid], b.spaceId, toSpaceId, copy);
  }

  // ------------------------------------------------------------------------------------------
  // Shortcuts and the toolbar button
  // ------------------------------------------------------------------------------------------

  /** Brings Tabla's UI to the front of a window: its Home Tab, or a new Tabla tab if there is none. */
  async openUi(windowId: number): Promise<void> {
    if (this.settings.hostMode === 'sidePanel') return;
    const tabs = (await soft(() => this.c.tabs.query({ windowId }))) ?? [];
    const home = tabs.find((t) => this.isHome(t));
    if (home) {
      if (home.discarded || home.status === 'unloaded') await soft(() => this.c.tabs.reload(home.id!));
      await soft(() => this.c.tabs.update(home.id!, { active: true }));
    } else await soft(() => this.c.tabs.create({ windowId, url: this.homeUrl, active: true, ...(this.bindings.has(windowId) ? { pinned: true, index: 0 } : {}) }));
    await soft(() => this.c.windows.update(windowId, { focused: true }));
  }

  /**
   * A keyboard command. The intent is written to storage.session before anything else, so a worker
   * that was asleep still opens the right overlay once the UI connects. `tab` is the active tab at
   * the time of the keypress: for "move current tab" that is the subject, unless it is Tabla itself.
   */
  async onCommand(command: string, tab?: Tab): Promise<void> {
    const windowId = tab?.windowId ?? (await soft(() => this.c.windows.getLastFocused()))?.id;
    if (windowId === undefined) return;
    const intents: Record<string, UiIntent['intent']> = { 'universal-search': 'search', 'quick-switcher': 'switcher', 'new-space': 'new-space', 'quick-save-move': 'quick-move', 'open-manager': 'palette', 'close-space': 'close-space' };
    if (command === 'collapse-other-groups') return this.collapseOtherGroups(windowId, tab);
    const intentName = intents[command];
    if (!intentName) return;
    const stored = (await this.c.storage.session.get('lastActive')).lastActive as typeof this.lastActive | undefined;
    const fixture = !tab || tab.url?.startsWith(this.origin) || tab.pendingUrl?.startsWith(this.origin);
    const subjectTabId = fixture ? stored?.[windowId]?.chromeTabId : tab.id;
    const intent: UiIntent = { windowId, intent: intentName, at: this.p.clock.now(), ...(subjectTabId !== undefined ? { subjectTabId } : {}) };
    await this.c.storage.session.set({ [`uiIntent:${windowId}`]: intent });
    await this.ready;
    if (this.bootError) return;
    if (command === 'close-space') {
      const b = this.bindings.get(windowId);
      await this.c.storage.session.remove(`uiIntent:${windowId}`);
      if (b && !this.restoring) { await this.closeSpace(b.spaceId); await this.emit(); }
      return;
    }
    for (const port of this.ports) { try { port.postMessage({ type: 'UI_INTENT', intent }); } catch { /* port closed */ } }
    await this.openUi(windowId);
  }

  async onActionClicked(tab?: Tab): Promise<void> {
    await this.ready;
    const windowId = tab?.windowId ?? (await soft(() => this.c.windows.getLastFocused()))?.id;
    if (windowId !== undefined) await this.openUi(windowId);
  }

  private async collapseOtherGroups(windowId: number, tab?: Tab): Promise<void> {
    for (const g of (await soft(() => this.c.tabGroups.query({ windowId }))) ?? []) if (g.id !== tab?.groupId) await soft(() => this.c.tabGroups.update(g.id, { collapsed: true }));
  }

  override async onAlarm(alarm: { name: string }): Promise<void> {
    await super.onAlarm(alarm);
    if (this.bootError) return;
    if (alarm.name === ALARM.backup && this.settings.backupEnabled && !this.frozen()) await this.backup.run();
    if (alarm.name === ALARM.parkedGrace) await this.sweepParked();
    if (alarm.name === ALARM.koshaSweep) await this.integrations.onAlarm();
    if (alarm.name === ALARM.sync) await this.sync.onAlarm();
  }

  onDownloadChanged(delta: { id: number; state?: { current?: string } }): void { this.backup?.onDownloadChanged(delta); }

  onConnect(port: chrome.runtime.Port): void {
    this.ports.add(port);
    port.onDisconnect.addListener(() => this.ports.delete(port));
  }

  // ------------------------------------------------------------------------------------------
  // RPC
  // ------------------------------------------------------------------------------------------

  /**
   * `sender`: who sent a runtime message (absent for the engine's own callers). Tabla's own pages
   * may ask anything. A content script runs inside a web page, so it may ask for exactly one thing:
   * to import a share, and only from a share page (`/s/...`) of a server this profile trusts.
   */
  async handleMessage(message: unknown, sender?: { id?: string; origin?: string; url?: string }): Promise<SwRpcResponse> {
    try {
      await this.ready;
      if (this.bootError) throw this.bootError;
      const parsed = SwRpcRequestSchema.safeParse(message);
      if (sender && !this.senderMay(sender, parsed.success ? parsed.data.type : undefined)) throw new RpcError('BAD_REQUEST', 'This page may not ask Tabla for that.');
      if (!parsed.success) throw new RpcError('BAD_REQUEST', 'Unknown or malformed request.');
      return { ok: true, data: await this.rpc(parsed.data) };
    } catch (err) {
      const code: ErrorCode = err instanceof RpcError ? err.code : err instanceof SchemaVersionError ? 'SCHEMA_VERSION' : err instanceof InvalidFileError || err instanceof InvalidBackupError ? 'INVALID_FILE' : 'INTERNAL';
      if (code === 'INTERNAL') this.p.log('rpc failed', (message as { type?: string })?.type, err);
      return { ok: false, code, message: (err as Error)?.message ?? 'Something went wrong.' };
    }
  }

  private senderMay(sender: { id?: string; origin?: string; url?: string }, type: string | undefined): boolean {
    const origin = sender.origin ?? originOf(sender.url ?? '');
    if (origin === this.origin) return true;
    if (type !== 'IMPORT_SHARE' || !origin || !this.sync.shareOrigins().includes(origin)) return false;
    try { return new URL(sender.url ?? '').pathname.startsWith('/s/'); } catch { return false; }
  }

  /** Runs engine work for a caller outside the UI and answers in the same { ok, data } / { ok, code, message } form. */
  async guarded<T>(work: () => Promise<T>): Promise<SwRpcResponse<T>> {
    try {
      await this.ready;
      if (this.bootError) throw this.bootError;
      if (this.restoring) throw new RpcError('RECOVERING', 'Tabla is restoring your windows. Try again in a moment.');
      return { ok: true, data: await work() };
    } catch (err) {
      const code: ErrorCode = err instanceof RpcError ? err.code : 'INTERNAL';
      if (code === 'INTERNAL') this.p.log('guarded work failed', err);
      return { ok: false, code, message: (err as Error)?.message ?? 'Something went wrong.' };
    }
  }

  /**
   * Applies a list of changes to existing Spaces and tabs as one commit with one undo record: the
   * moves a person ticked in the reorganize preview, or what an MCP caller was allowed to do. Every
   * Space and tab is checked inside the commit; a missing one refuses the whole list, so nothing
   * is half applied. Live windows follow afterwards, as for any other edit.
   */
  async applyOps(ops: McpWriteOp[], opts: { origin: CommitOrigin; expectedLibraryHlc?: string; source?: string }): Promise<{ batchId?: string; applied: number }> {
    this.guard(opts.expectedLibraryHlc);
    const spaceIds = new Set(ops.flatMap((op) => (op.op === 'move_tabs' ? [op.fromSpaceId, op.toSpaceId] : [op.spaceId])));
    const wins = [...spaceIds].map((id) => this.windowOfSpace(id)).filter((x): x is number => x !== undefined);
    const closing = ops.filter((op): op is Extract<McpWriteOp, { op: 'archive_space' | 'delete_space' }> => (op.op === 'archive_space' && op.archived) || op.op === 'delete_space').map((op) => op.spaceId);
    for (const id of closing) { const w = this.windowOfSpace(id); if (w !== undefined) await this.refuseUnsaveable(w, id); }
    // What is on screen is saved first, each save checking the revision the caller saw.
    const seen = await this.saveGuarded(wins, 'apply-changes', opts.expectedLibraryHlc, opts.origin === 'mcp');
    const tabs = ops.reduce((n, op) => n + (op.op === 'move_tabs' || op.op === 'close_tabs' ? op.tabIds.length : 0), 0);
    const label = ops.length === 1 && ops[0]!.op === 'move_tabs' ? `Move ${tabs} tab${tabs === 1 ? '' : 's'}` : `${ops.length} change${ops.length === 1 ? '' : 's'}${opts.source ? ` from ${opts.source}` : ''}`;
    const touched = new Set<string>();
    const gone: string[] = [];
    const { batchId } = await this.lib.commit(async (w) => {
      this.guard(seen);
      const need = async (id: string) => { const s = await w.get('spaces', id); if (!s || s.state === 2) throw new RpcError('NOT_FOUND', 'One of those spaces no longer exists.'); return s; };
      // The whole list is checked before the first write. A write mints a clock value; a list that
      // is then refused would leave the library's revision moved with nothing committed, and the
      // caller's next request, made against the revision it knows, would be turned away as stale.
      for (const op of ops) {
        if (op.op === 'move_tabs') {
          const to = await need(op.toSpaceId);
          await need(op.fromSpaceId);
          if (to.state !== 0 || to.isTemporary || op.toSpaceId === op.fromSpaceId) throw new RpcError('BAD_REQUEST', 'Tabs can only be moved into another open, named space.');
        } else await need(op.spaceId);
        if (op.op === 'move_tabs' || op.op === 'close_tabs') {
          const home = op.op === 'move_tabs' ? op.fromSpaceId : op.spaceId;
          for (const id of op.tabIds) { const r = await w.get('tabs', id); if (!r || r.spaceId !== home || r.state !== 0) throw new RpcError('NOT_FOUND', 'One of those tabs is no longer in that space.'); }
        }
      }
      for (const op of ops) {
        if (op.op === 'move_tabs') {
          const to = await need(op.toSpaceId);
          await need(op.fromSpaceId);
          if (to.state !== 0 || to.isTemporary || op.toSpaceId === op.fromSpaceId) throw new RpcError('BAD_REQUEST', 'Tabs can only be moved into another open, named space.');
          let order = (await this.lib.tabsOf(op.toSpaceId)).reduce((max, r) => Math.max(max, r.order + 1), 0);
          for (const id of op.tabIds) {
            const r = await w.get('tabs', id);
            if (!r || r.spaceId !== op.fromSpaceId || r.state !== 0) throw new RpcError('NOT_FOUND', 'One of those tabs is no longer in that space.');
            w.patch('tabs', r, { spaceId: op.toSpaceId, tabGroupId: undefined, splitViewPairId: undefined, pinned: false, order: order++ });
            gone.push(id);
          }
          touched.add(op.fromSpaceId).add(op.toSpaceId);
        } else if (op.op === 'close_tabs') {
          await need(op.spaceId);
          for (const id of op.tabIds) {
            const r = await w.get('tabs', id);
            if (!r || r.spaceId !== op.spaceId || r.state !== 0) throw new RpcError('NOT_FOUND', 'One of those tabs is no longer in that space.');
            w.patch('tabs', r, { state: 2 });
            gone.push(id);
          }
          touched.add(op.spaceId);
        } else if (op.op === 'rename_space') {
          w.patch('spaces', await need(op.spaceId), { title: op.title.trim(), isTemporary: false, closedAt: undefined });
        } else if (op.op === 'set_space_kind') {
          w.patch('spaces', await need(op.spaceId), { spaceKind: op.spaceKind, spaceKindSource: 'user', ...(op.spaceKind === 'knowledge' ? {} : { koshaSyncEnabled: false }) });
        } else {
          w.patch('spaces', await need(op.spaceId), { state: op.op === 'delete_space' ? 2 : op.archived ? 1 : 0 });
        }
      }
    }, { undoLabel: label, origin: opts.origin });
    for (const b of this.bindings.values()) b.deferredTabIds = b.deferredTabIds.filter((id) => !gone.includes(id));
    for (const id of closing) await this.closeSpace(id, { alreadySaved: true });
    await this.syncMany([...touched].filter((id) => !closing.includes(id)));
    await this.emit({ message: label.replace(/^Move /, 'Moved '), ...(batchId ? { batchId } : {}) });
    return { batchId, applied: ops.length };
  }

  /**
   * What undoing a batch would do, for a caller that must decide whether to ask first: how many
   * tabs it touches, and whether it takes something away (undoing a creation removes what was
   * created; undoing an unarchive archives again).
   */
  async describeUndo(batchId: string): Promise<{ label: string; tabs: number; destructive: boolean; libraryHlc: string }> {
    const libraryHlc = this.lib.libraryHlc(); // read first: the description is of the library at this revision, or of an earlier one
    const row = await this.lib.db.get('undoJournal', batchId);
    if (!row || row.undoneAt || row.expiresAt < this.now()) throw new RpcError('NOT_FOUND', 'That action can no longer be undone.');
    const state = (r: Record<string, unknown> | null) => (r ? (r.state as number) : 2);
    return {
      label: row.label,
      tabs: row.ops.filter((op) => op.store === 'tabs').length,
      destructive: row.ops.some((op) => state(op.pre) !== 0 && state(op.post) === 0),
      libraryHlc,
    };
  }

  /** Destructive confirmations carry the library clock they were opened at; a change since then refuses. */
  private guard(expected: string | undefined): void {
    if (expected !== undefined && expected !== this.lib.libraryHlc()) throw new RpcError('STALE', 'Your spaces changed while this was open. Check again and confirm.');
  }

  private async rpc(req: SwRpcRequest): Promise<unknown> {
    const readOnly = req.type === 'GET_STATE' || req.type === 'UI_READY' || req.type.startsWith('LIST_') || req.type === 'PREVIEW_WORKONA' || req.type === 'SEARCH_SEMANTIC' || req.type === 'GET_SECRET_STATUS' || req.type === 'AI_PREVIEW_OPEN' || req.type === 'SYNC_PREPARE_E2E';
    await this.checkDeadlines(!readOnly);
    if (this.restoring && !readOnly) throw new RpcError('RECOVERING', 'Tabla is restoring your windows. Try again in a moment.');
    const toast = (message: string, batchId?: string) => this.emit({ message, ...(batchId ? { batchId } : {}) });
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    if (this.integrations.handles(req)) return this.integrations.rpc(req);
    if (this.sync.handles(req)) return this.sync.rpc(req);

    switch (req.type) {
      case 'GET_STATE':
        if (req.sinceRev !== undefined && req.sinceRev === this.stateRev) return { upToDate: true, stateRev: this.stateRev, intent: req.windowId === undefined ? undefined : await this.takeIntent(req.windowId) };
        return this.fullState(req.windowId);
      case 'UI_READY':
        if (req.usageBytes !== undefined) this.storageInfo = { usageBytes: req.usageBytes, persisted: !!req.persisted };
        return { ok: true };
      case 'SWITCH_SPACE': return this.switchSpace(req.windowId, req.targetSpaceId, req.openInNewWindow);
      case 'ADOPT_WINDOW': {
        const r = await this.adoptWindow(req.windowId, req.title, req.color, req.groupId);
        await toast('Window adopted as a space', r.batchId);
        return r;
      }
      case 'DISMISS_FIRST_RUN':
        if (this.firstRunOffer) { this.firstRunOffer = { ...this.firstRunOffer, dismissed: true }; await this.lib.setMeta('firstRunOffer', this.firstRunOffer); }
        return this.emit();
      case 'CLOSE_SPACE': await this.closeSpace(req.spaceId); return this.emit();
      case 'CLOSE_ALL_SPACES':
      case 'CLOSE_ALL_UNSAVED_SPACES': {
        const onlyTemp = req.type === 'CLOSE_ALL_UNSAVED_SPACES';
        const open = new Set([...[...this.bindings.values()].filter((b) => b.windowId !== req.exceptWindowId).map((b) => b.spaceId), ...[...this.vaultTabs.values()].map((e) => e.spaceId)]);
        for (const id of open) { const s = await this.lib.get('spaces', id); if (s && (!onlyTemp || s.isTemporary)) await this.closeSpace(id); }
        return this.emit();
      }
      case 'CLEAR_UNSAVED_CLOSED': {
        this.guard(req.expectedLibraryHlc);
        const wanted = new Set(req.spaceIds);
        const { result: n, batchId } = await this.lib.commit(async (w) => {
          // Checked again here, under the commit lock: nothing can land between this check and the write.
          this.guard(req.expectedLibraryHlc);
          // A Space with live tabs anywhere (a window, the Vault, a parked group) is not a closed window.
          const bound = new Set([...this.bindings.values(), ...this.vaultTabs.values(), ...this.parked.values()].map((b) => b.spaceId));
          let count = 0;
          // Only the entries that were on screen, and only while each is still a closed unnamed window.
          for (const s of await this.lib.all('spaces')) if (wanted.has(s.id) && s.isTemporary && s.state === 0 && !bound.has(s.id)) { w.patch('spaces', s, { state: 2 }); count += 1; }
          return count;
        }, { undoLabel: 'Clear unsaved' });
        return toast(`Cleared ${plural(n, 'unsaved window')}`, batchId);
      }
      case 'CREATE_SPACE': {
        // A name a person types can hold a share link: its key is cut off before it is stored or named in the undo record.
        const title = redactShareKey(req.title).trim() || 'Untitled';
        const { result: space, batchId } = await this.lib.commit((w) => w.create('spaces', this.lib.spaceFields(this.now(), { title, groupId: req.groupId, color: req.color ?? 'blue', isTemporary: req.isTemporary, spaceKind: req.spaceKind })), { undoLabel: `Create space ${title}` });
        if (req.fromTabIds?.length && req.fromSpaceId) await this.moveTabs(req.fromTabIds, req.fromSpaceId, space.id);
        if (req.openInWindowId !== undefined) await this.switchSpace(req.openInWindowId, space.id); else await toast(`Created ${space.title}`, batchId);
        return { spaceId: space.id };
      }
      case 'UPDATE_SPACE': {
        this.guard(req.expectedLibraryHlc);
        const space = await this.lib.get('spaces', req.spaceId);
        if (!space) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
        const patch: Partial<Space> = { ...req.patch };
        if (patch.title !== undefined) { patch.title = patch.title.trim() || space.title; patch.isTemporary = false; patch.closedAt = undefined; } // naming an Unsaved session keeps it
        // A name or note a person types can hold a share link: its key is cut off before the write
        // (and the undo record made from it), as it is for a tab's address.
        if (patch.title !== undefined) patch.title = redactShareKey(patch.title);
        if (patch.description !== undefined) patch.description = redactShareKey(patch.description);
        if (patch.spaceKind !== undefined) {
          patch.spaceKindSource = 'user';
          // Work never mirrors. Knowledge mirrors to Kosha from now on when the person has set Kosha up and left auto-sync on.
          if (patch.spaceKind !== 'knowledge') patch.koshaSyncEnabled = false;
          else if (patch.koshaSyncEnabled === undefined && this.integrations.kosha.automatic() && !space.isTemporary) patch.koshaSyncEnabled = true;
        }
        // Patched from the row as it is inside the commit, so two edits at once cannot overwrite each other.
        const { batchId } = await this.lib.commit(async (w) => { const cur = await w.get('spaces', space.id); if (cur) w.patch('spaces', cur, patch); }, { undoLabel: `Edit ${space.title}`, origin: 'user' });
        if (patch.title !== undefined) this.backupIfDue();
        return toast(patch.title && patch.title !== space.title ? `Renamed to ${patch.title}` : 'Space updated', batchId);
      }
      case 'DUPLICATE_SPACE': {
        const space = await this.lib.get('spaces', req.spaceId);
        if (!space) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
        const tabs = await this.lib.tabsOf(space.id);
        const { result: copy, batchId } = await this.lib.commit((w) => {
          const s = w.create('spaces', { ...this.lib.spaceFields(this.now(), { title: `${space.title} copy`, groupId: space.groupId, color: space.color, spaceKind: space.spaceKind, spaceKindSource: space.spaceKindSource }), closedAt: undefined });
          tabs.forEach((t, i) => w.create('tabs', this.lib.tabFields(this.now(), s.id, { url: t.url, title: t.title, order: i, pinned: t.pinned, favIconUrl: t.favIconUrl, keepRunning: t.keepRunning, importedFrom: t.importedFrom })));
          return s;
        }, { undoLabel: `Duplicate ${space.title}` });
        await toast(`Duplicated as ${copy.title}`, batchId);
        return { spaceId: copy.id };
      }
      case 'ARCHIVE_SPACE':
      case 'DELETE_SPACE':
        // Serialized with any switch into this Space, so it cannot be opened while it is being removed.
        return this.p.locks.request(LOCK.space(req.spaceId), async () => {
          // First, and before anything is touched: is the library still what the person confirmed against?
          this.guard(req.expectedLibraryHlc);
          const space = await this.lib.get('spaces', req.spaceId);
          if (!space || space.state === 2) throw new RpcError('NOT_FOUND', 'That space no longer exists.');
          const state = req.type === 'DELETE_SPACE' ? 2 : req.archived ? 1 : 0;
          const windowId = state !== 0 ? this.windowOfSpace(space.id) : undefined;
          if (windowId !== undefined) await this.refuseUnsaveable(windowId, space.id);
          // The window as it is now goes into the Space first (an undo then brings back what was on
          // screen). That save, and the write below, each verify the revision inside the commit lock,
          // so an edit from anywhere else (a tab moved in, a rename) refuses the whole action while
          // the window is still open and nothing has been removed.
          const seen = await this.saveGuarded(windowId === undefined ? [] : [windowId], state === 2 ? 'delete-space' : 'archive-space', req.expectedLibraryHlc);
          // One write on the Space row only: its tabs keep their own state and follow the parent when read.
          const { batchId } = await this.lib.commit(async (w) => {
            this.guard(seen);
            const cur = await w.get('spaces', req.spaceId);
            if (cur) w.patch('spaces', cur, { state });
          }, { undoLabel: `${state === 2 ? 'Delete' : state === 1 ? 'Archive' : 'Unarchive'} ${space.title}`, origin: 'user' });
          // Only now do its window or its Vault tabs go away.
          if (state !== 0) await this.closeSpace(space.id, { alreadySaved: true });
          return toast(`${state === 2 ? 'Deleted' : state === 1 ? 'Archived' : 'Restored'} ${space.title}`, batchId);
        });
      case 'CREATE_GROUP': {
        const order = (await this.lib.all('spaceGroups')).length;
        const { result } = await this.lib.commit((w) => w.create('spaceGroups', this.lib.groupFields(this.now(), req.title.trim() || 'New section', order)));
        await this.emit();
        return { groupId: result.id };
      }
      case 'UPDATE_GROUP':
      case 'DELETE_GROUP': {
        const group = await this.lib.get('spaceGroups', req.groupId);
        if (!group) throw new RpcError('NOT_FOUND', 'That section no longer exists.');
        const { batchId } = await this.lib.commit(async (w) => {
          const cur = (await w.get('spaceGroups', group.id)) ?? group;
          if (req.type === 'UPDATE_GROUP') { w.patch('spaceGroups', cur, req.patch); return; }
          w.patch('spaceGroups', cur, { state: 2 });
          // Its Spaces are kept: they move to the top level.
          for (const s of await this.lib.all('spaces')) if (s.groupId === group.id) w.patch('spaces', s, { groupId: null });
        }, req.type === 'DELETE_GROUP' ? { undoLabel: `Delete section ${group.title}` } : {});
        return req.type === 'DELETE_GROUP' ? toast(`Deleted section ${group.title}`, batchId) : this.emit();
      }
      case 'REORDER_TABS': return toast('Tabs reordered', await this.reorderTabs(req.spaceId, req.orderedIds));
      case 'MOVE_TABS': {
        const batchId = await this.moveTabs(req.tabIds, req.fromSpaceId, req.toSpaceId, req.copy, req.toIndex);
        const to = await this.lib.get('spaces', req.toSpaceId);
        if (req.openInWindowId !== undefined) await this.switchSpace(req.openInWindowId, req.toSpaceId);
        return toast(`${req.copy ? 'Copied' : 'Moved'} ${plural(req.tabIds.length, 'tab')} to ${to?.title ?? 'space'}`, batchId);
      }
      case 'MOVE_CHROME_TAB': {
        const batchId = await this.moveChromeTab(req.chromeTabId, req.toSpaceId, req.copy);
        return toast(`${req.copy ? 'Copied' : 'Moved'} tab to ${(await this.lib.get('spaces', req.toSpaceId))?.title ?? 'space'}`, batchId);
      }
      case 'CLOSE_TABS': return toast(`Closed ${plural(req.tabIds.length, 'tab')}`, await this.closeTabs(req.spaceId, req.tabIds, `Close ${plural(req.tabIds.length, 'tab')}`, 'user'));
      case 'SORT_TABS': {
        const sortWin = this.windowOfSpace(req.spaceId);
        if (sortWin !== undefined) await this.saveWindow(sortWin, 'sort', true);
        const tabs = await this.lib.tabsOf(req.spaceId);
        const key = (t: TabRecord) => (req.by === 'domain' ? `${domainOf(t.url)}\u0000${t.title}` : t.title).toLowerCase();
        const sorted = [...tabs].sort((a, b) => Number(b.pinned) - Number(a.pinned) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
        const { batchId } = await this.lib.commit(async (w) => { for (const [i, t] of sorted.entries()) { const cur = await w.get('tabs', t.id); if (cur && cur.state === 0) w.patch('tabs', cur, { order: i }); } }, { undoLabel: 'Sort tabs' });
        await this.applyOrder(req.spaceId);
        if (sortWin !== undefined) await this.saveWindow(sortWin, 'sort', true);
        return toast('Tabs sorted', batchId);
      }
      case 'RELOAD_TABS': {
        const b = this.bindings.get(this.windowOfSpace(req.spaceId) ?? -1);
        for (const cid of Object.keys(b?.tabMap ?? {})) await soft(() => this.c.tabs.reload(Number(cid)));
        return { ok: true };
      }
      case 'FOCUS_TAB': {
        const rec = await this.lib.get('tabs', req.tabId);
        if (!rec || rec.state !== 0) throw new RpcError('NOT_FOUND', 'That tab is no longer saved.');
        if (req.newCopy || req.background) {
          if (!isRestorableUrl(rec.url, { extensionOrigin: this.origin })) throw new RpcError('BAD_REQUEST', 'This address cannot be opened.');
          await this.c.tabs.create({ windowId: req.windowId, url: normalizeRestorableUrl(rec.url), active: !req.background });
          return { ok: true };
        }
        await this.focusSavedTab(req.spaceId, rec, req.windowId);
        return { ok: true };
      }
      case 'FOCUS_CHROME_TAB': {
        // Going back to the previous tab is navigation only: nothing is written to the library.
        const tab = await soft(() => this.c.tabs.get(req.chromeTabId));
        // Where the tab belongs now. One that a Close-on-switch closed is still known by the saved tab it was.
        const remembered = this.recent.find((r) => r.chromeTabId === req.chromeTabId);
        const owner = (tab ? this.ownerOf(req.chromeTabId) : undefined) ?? (remembered?.spaceId && remembered.tabId ? { spaceId: remembered.spaceId, tabId: remembered.tabId, where: 'closed' as const } : undefined);
        const pinnedHere = this.parked.get(req.chromeTabId)?.pin; // a window-scoped pin sits in plain sight in its window
        if (tab && tab.windowId !== this.vaultWindowId && (!owner || owner.where === 'window' || pinnedHere)) {
          await soft(() => this.c.tabs.update(req.chromeTabId, { active: true }));
          await soft(() => this.c.windows.update(tab.windowId, { focused: true }));
          return { ok: true };
        }
        // It rests in the Vault or in a parked group (or was closed): the way back is to switch to
        // its Space, which brings the tab into a window. The hidden Vault window is never focused.
        const rec = owner ? await this.lib.get('tabs', owner.tabId) : undefined;
        if (!owner || !rec || rec.state !== 0 || rec.spaceId !== owner.spaceId) throw new RpcError('NOT_FOUND', 'That tab is no longer open.');
        const from = req.windowId ?? (await soft(() => this.c.windows.getLastFocused()))?.id;
        if (from === undefined || from === this.vaultWindowId) throw new RpcError('NOT_FOUND', 'That tab is no longer open.');
        await this.focusSavedTab(owner.spaceId, rec, from);
        return { ok: true };
      }
      case 'OPEN_URL':
        if (!isRestorableUrl(req.url, { extensionOrigin: this.origin })) throw new RpcError('BAD_REQUEST', 'This address cannot be opened.');
        await this.c.tabs.create({ windowId: req.windowId, url: normalizeRestorableUrl(req.url), active: !req.background });
        return { ok: true };
      case 'MUTE_SPACE_TABS': {
        // Only this Space's tabs: its Vault or parked tabs, or its window's tabs when it is open.
        const b = this.bindings.get(this.windowOfSpace(req.spaceId) ?? -1);
        const ids = b ? Object.keys(b.tabMap).map(Number) : [...this.vaultTabs, ...this.parked].filter(([, e]) => e.spaceId === req.spaceId).map(([cid]) => cid);
        for (const cid of ids) await soft(() => this.c.tabs.update(cid, { muted: req.muted }));
        return this.emit();
      }
      case 'LOAD_DEFERRED_TAB': {
        const b = this.bindings.get(this.windowOfSpace(req.spaceId) ?? -1);
        const rec = await this.lib.get('tabs', req.tabId);
        if (!b || !rec || !b.deferredTabIds.includes(rec.id)) throw new RpcError('NOT_FOUND', 'That tab is already loaded or gone.');
        await this.loadDeferred(b, rec);
        return this.emit();
      }
      case 'RESOLVE_SHRINK': {
        const b = this.bindings.get(req.windowId);
        if (!b?.shrink) return { ok: true };
        const held = b.heldRemovals ?? [];
        b.shrink = undefined;
        b.heldRemovals = undefined;
        if (req.action === 'keep') return toast(`Kept the smaller window`, await this.closeTabs(b.spaceId, held, `Remove ${plural(held.length, 'tab')} missing from the window`));
        await this.syncLive(b.spaceId, true);
        return toast(`Restored ${plural(held.length, 'tab')}`);
      }
      case 'LIST_SNAPSHOTS': return this.snaps.list(req.spaceId) satisfies Promise<SnapshotView[]>;
      case 'RESTORE_SNAPSHOT': {
        this.guard(req.expectedLibraryHlc);
        const snap = await this.snaps.get(req.spaceId, req.snapshotId);
        if (!snap) throw new RpcError('NOT_FOUND', 'That snapshot is no longer kept.');
        const wanted = snap.tabs.filter((t) => !req.tabIds || req.tabIds.includes(t.id));
        const end = (await this.lib.tabsOf(req.spaceId)).reduce((max, r) => Math.max(max, r.order + 1), 0);
        // A restored tab goes back into its tab group when that group still exists in this Space.
        const groupsHere = new Set((await this.lib.tabGroupsOf(req.spaceId)).map((g) => g.id));
        const { result: n, batchId } = await this.lib.commit(async (w) => {
          this.guard(req.expectedLibraryHlc); // again under the commit lock, so nothing lands in between
          let count = 0;
          for (const t of wanted) {
            const rec = await w.get('tabs', t.id);
            const sameSpace = rec?.spaceId === req.spaceId;
            if (rec?.state === 0 && sameSpace && rec.strictUrlKey === strictUrlKey(t.url)) continue; // still open on that page: nothing to restore
            // The tab is open but has moved on to another page: the old page comes back beside it.
            if (rec && sameSpace && rec.state !== 0) w.patch('tabs', rec, { state: 0, url: t.url, strictUrlKey: strictUrlKey(t.url), looseUrlKey: looseUrlKey(t.url), title: t.title, order: end + count });
            else w.create('tabs', this.lib.tabFields(this.now(), req.spaceId, { url: t.url, title: t.title, order: end + count, pinned: t.pinned, importedFrom: t.importedFrom, ...(t.tabGroupId && groupsHere.has(t.tabGroupId) ? { tabGroupId: t.tabGroupId } : {}) }));
            count += 1;
          }
          return count;
        }, { undoLabel: `Restore tabs from a snapshot` });
        await this.syncLive(req.spaceId);
        await this.snapshot(req.spaceId, 'restore-snapshot', true);
        await toast(`Restored ${plural(n, 'tab')}`, batchId);
        return { restored: n, batchId };
      }
      case 'LIST_UNDO_JOURNAL': return (await this.lib.listUndo()).map((r): UndoEntryView => ({ batchId: r.batchId, at: r.at, label: r.label, undoneAt: r.undoneAt, expiresAt: r.expiresAt }));
      case 'UNDO_BATCH': {
        // What is on screen is saved first, so the undo compares against the present, not a stale copy.
        // With a revision (an undo approved in the Mac app), each save and the undo itself check it,
        // as every other approved change does: nothing from elsewhere lands in between.
        this.guard(req.expectedLibraryHlc);
        const seen = await this.saveGuarded([...this.bindings.keys()], 'undo', req.expectedLibraryHlc, true);
        const check = () => this.guard(seen);
        // An operation that finishes in its window after its record is listed (adoption saves its
        // tabs in a second step) holds that window's lock until it is done: undo waits for it, so it
        // reverts the whole operation and never a half-written record.
        const ctx = (await this.lib.db.get('undoJournal', req.batchId))?.windowContext;
        const r = ctx === undefined ? await this.lib.undo(req.batchId, check) : await this.withWindow(ctx, () => this.lib.undo(req.batchId, check));
        if (!r) throw new RpcError('NOT_FOUND', 'That action can no longer be undone.');
        // A window whose Space was un-created is simply left alone again: its tabs stay open.
        for (const b of [...this.bindings.values()]) { const s = await this.lib.get('spaces', b.spaceId); if (s?.state === 2) { this.bindings.delete(b.windowId); this.unmanaged.add(b.windowId); } }
        // Order first (the browser tabs follow the restored order), then membership.
        for (const id of r.affectedSpaceIds) await this.applyOrder(id);
        await this.syncMany(r.affectedSpaceIds);
        await this.persistRuntime();
        await this.emit({ message: r.skipped ? `Undone. ${plural(r.skipped, 'later edit')} left as is.` : 'Undone' });
        return r;
      }
      case 'PREVIEW_WORKONA': return planWorkonaImport(req.rawJson, { includeEmptyArchived: false, importLegacyResourcesAsTabs: false }, this.now()).summary;
      case 'IMPORT_WORKONA': {
        const plan = planWorkonaImport(req.rawJson, req.options, this.now());
        const { batchId } = await this.lib.commit((w) => {
          for (const g of plan.groups) w.create('spaceGroups', g);
          for (const s of plan.spaces) w.create('spaces', s);
          for (const t of plan.tabs) w.create('tabs', t);
        }, { undoLabel: 'Import from Workona' });
        await this.snaps.recordGlobal('import', plan.summary, this.now());
        await toast(`Imported ${plural(plan.summary.spaces + plan.summary.archivedSpaces, 'space')}`, batchId);
        if (this.settings.backupEnabled) this.spawn(this.backup.run());
        return { ...plan.summary, batchId };
      }
      case 'LIST_DUPLICATES': {
        const spaces = new Map((await this.lib.all('spaces')).map((s) => [s.id, s]));
        const tabs = (await this.lib.all('tabs')).filter((t) => t.state === 0 && spaces.get(t.spaceId)?.state !== 2);
        return findDuplicates(tabs, req.spaceId) satisfies DuplicateGroup[];
      }
      case 'APPLY_DUPLICATE_CLEANUP': {
        this.guard(req.expectedLibraryHlc);
        // Save what is on screen, then check that nothing else changed since the preview. The list
        // is rebuilt as well, and only tabs that are still a spare copy now are closed.
        const seen = await this.saveGuarded([...this.bindings.keys()], 'duplicate-cleanup', req.expectedLibraryHlc);
        const spaceOf = new Map((await this.lib.all('spaces')).map((s) => [s.id, s]));
        const current = (await this.lib.all('tabs')).filter((t) => t.state === 0 && spaceOf.get(t.spaceId)?.state !== 2);
        // Only at the level that was previewed: an "exact address" choice never closes a tab that is now merely the same page.
        const level = req.match ?? 'strict';
        const stillSpare = new Set(findDuplicates(current).filter((g) => level === 'loose' || g.match === 'strict').flatMap((g) => g.remove));
        const spaces = new Set<string>();
        const { result: closed, batchId } = await this.lib.commit(async (w) => {
          this.guard(seen);
          let n = 0;
          for (const id of req.removals) { const r = stillSpare.has(id) ? await w.get('tabs', id) : undefined; if (r && r.state === 0) { w.patch('tabs', r, { state: 2 }); spaces.add(r.spaceId); n += 1; } }
          return n;
        }, { undoLabel: `Close ${plural(req.removals.length, 'duplicate tab')}` });
        await this.syncMany(spaces);
        const skipped = req.removals.length - closed;
        return toast(`Closed ${plural(closed, 'duplicate tab')}${skipped ? `. ${skipped} had changed and ${skipped === 1 ? 'was' : 'were'} left open.` : ''}`, batchId);
      }
      case 'EXPORT_BACKUP': {
        if (req.download === false) {
          // The same check as the Downloads backup: a file that would not restore is never handed out.
          const payload = await this.backup.payload({ includeHistory: req.includeHistory });
          if (!BackupV1.safeParse(payload).success) throw new RpcError('INTERNAL', 'Tabla found data it could not write to a backup safely. Nothing was written.');
          return { json: JSON.stringify(payload), fileName: `tabla-${safeLabel(this.profileLabel)}-${this.lib.deviceId8}-latest.json` };
        }
        return this.backup.run(true) satisfies Promise<BackupStatus>;
      }
      case 'RESTORE_BACKUP': {
        this.guard(req.expectedLibraryHlc);
        // The whole file is checked before anything is written: a file that will not restore leaves no trace.
        const file = await this.backup.validate(req.rawJson);
        const seen = await this.saveGuarded([...this.bindings.keys()], 'restore-backup', req.expectedLibraryHlc);
        // Keep the whole library as it was just before: the undo record expires after 7 days, this stays.
        // Written before the merge: if anything after this fails, the copy of the old library is already kept.
        await this.snaps.recordGlobal('restore-backup', { before: await this.lib.view() }, this.now());
        const r = await this.backup.restore(file, () => this.guard(seen));
        for (const b of [...this.bindings.values()]) await this.syncLive(b.spaceId, true, true);
        await toast(`Restored ${plural(r.counts.spaces, 'space')} from the backup`, r.batchId);
        return r;
      }
      case 'RECORD_FRECENCY': {
        // Local only: no HLC, never synced.
        const row = (await this.lib.db.get('localFrecency', req.looseUrlKey)) ?? { looseUrlKey: req.looseUrlKey, openCount: 0, lastOpenedAt: 0 };
        await this.lib.db.put('localFrecency', { ...row, openCount: row.openCount + 1, lastOpenedAt: this.now() });
        return { ok: true };
      }
      case 'LIST_FRECENCY': return this.lib.db.getAll('localFrecency');
      case 'LIST_SEARCH_SNAPSHOT_TABS': return this.closedSnapshotTabs();
      case 'UPDATE_SETTINGS': {
        const { profileLabel, ...patch } = req.patch;
        const before = this.settings;
        this.settings = SettingsSchema.parse({ ...before, ...patch });
        await this.lib.setMeta('settings', this.settings);
        if (profileLabel && profileLabel !== this.profileLabel) {
          // A new label means a new backup folder; the old one stays on disk and is listed in Settings.
          const prior = this.backup.folder();
          this.profileLabel = profileLabel;
          await this.lib.setMeta('profileLabel', profileLabel);
          this.backupStatus = { ...this.backupStatus, priorFolders: [...new Set([...this.backupStatus.priorFolders, prior])] };
          await this.lib.setMeta('backupStatus', this.backupStatus);
        }
        if (before.hostMode !== this.settings.hostMode) await this.applyHostMode(true);
        await soft(() => this.backup.schedule(this.settings.backupEnabled));
        if (before.koshaUrl !== this.settings.koshaUrl) { await this.integrations.kosha.reset(); await this.integrations.refreshPermissions(); }
        if (!before.autoClassifySpaces && this.settings.autoClassifySpaces) this.spawn(this.integrations.classifyNext());
        // Switched back on: Knowledge Spaces not mirrored yet start, and the mirrored ones catch up.
        if (!before.koshaAutoSync && this.settings.koshaAutoSync) await this.integrations.enrollKnowledgeSpaces();
        return this.emit();
      }
      case 'UPDATE_THEME': {
        const custom = req.customTheme === undefined ? undefined : parseTheme(req.customTheme);
        this.themeConfig = custom ? { presetId: custom.id, customTheme: custom } : { presetId: builtInTheme(req.presetId ?? this.themeConfig.presetId).id };
        await this.lib.setMeta('themeConfig', this.themeConfig);
        return this.emit();
      }
    }
  }

  /**
   * Brings a saved tab to the front: in the window its Space is open in, or by switching `windowId`
   * to that Space first (which takes its tabs out of the Vault or reopens them). Navigation only:
   * nothing is written to the synced library.
   */
  private async focusSavedTab(spaceId: string, rec: TabRecord, fromWindowId: number): Promise<void> {
    let windowId = this.windowOfSpace(spaceId);
    if (windowId === undefined) windowId = (await this.switchSpace(fromWindowId, spaceId)).windowId;
    const b = this.bindings.get(windowId);
    let cid = Object.entries(b?.tabMap ?? {}).find(([, rid]) => rid === rec.id)?.[0];
    if (cid === undefined && b?.deferredTabIds.includes(rec.id)) cid = String(await this.loadDeferred(b, rec));
    if (cid !== undefined) { await soft(() => this.c.tabs.update(Number(cid), { active: true })); await soft(() => this.c.windows.update(windowId!, { focused: true })); }
  }

  /**
   * Moves a Space's loaded browser tabs into the order of its saved tabs (after a sort, a reorder
   * or an undo). Only tabs that are out of place are moved, each straight to its position, so a
   * tab group or Split View that was not dragged apart stays together.
   */
  private async applyOrder(spaceId: string): Promise<void> {
    const windowId = this.windowOfSpace(spaceId);
    if (windowId === undefined) return;
    const records = await this.lib.tabsOf(spaceId);
    const b = this.bindings.get(windowId);
    if (!b) return;
    // Fenced by hand, with no save at the end: the caller decides when the window is read back
    // (after an undo, restored tabs must be reopened first or that save would drop them again).
    const nested = this.fences.has(windowId);
    this.fences.add(windowId);
    try {
      const cidOf = new Map(Object.entries(b.tabMap).map(([cid, rid]) => [rid, Number(cid)]));
      const wanted = records.filter((t) => !t.pinned && cidOf.has(t.id)).map((t) => cidOf.get(t.id)!);
      const want = new Set(wanted);
      const now = ((await soft(() => this.c.tabs.query({ windowId }))) ?? []).sort((x, y) => x.index - y.index).map((t) => t.id!).filter((id) => want.has(id));
      for (let i = 0; i < wanted.length; i++) {
        if (now[i] === wanted[i] || !now.includes(wanted[i]!)) continue;
        // Everything before position i is already right, so the tab wanted here sits further on: it
        // takes the place of the tab that is here now, and the tabs between shift along by one.
        const at = (await soft(() => this.c.tabs.get(now[i]!)))?.index;
        if (at === undefined) continue;
        await soft(() => this.tabOp(() => this.c.tabs.move(wanted[i]!, { index: at })));
        now.splice(now.indexOf(wanted[i]!), 1);
        now.splice(i, 0, wanted[i]!);
      }
    } finally { if (!nested) this.fences.delete(windowId); }
  }

  private async loadDeferred(b: Binding, rec: TabRecord): Promise<number> {
    if (!isRestorableUrl(rec.url, { extensionOrigin: this.origin })) throw new RpcError('BAD_REQUEST', 'This address cannot be opened by an extension.');
    return this.fenced(b.windowId, async () => {
      const t = await this.tabOp(() => this.c.tabs.create({ windowId: b.windowId, url: normalizeRestorableUrl(rec.url), active: true, pinned: rec.pinned }));
      b.tabMap[t.id!] = rec.id;
      b.deferredTabIds = b.deferredTabIds.filter((id) => id !== rec.id);
      await this.persistRuntime();
      return t.id!;
    });
  }

  /**
   * Search source: tabs that appear in a Space's recent snapshots but are not in it now, one entry
   * per page (loose key), from the newest 20 snapshots of each Space.
   */
  private async closedSnapshotTabs(): Promise<Array<{ spaceId: string; url: string; title: string; at: number }>> {
    const out: Array<{ spaceId: string; url: string; title: string; at: number }> = [];
    for (const space of await this.lib.all('spaces')) {
      if (space.state === 2) continue;
      const open = new Set((await this.lib.tabsOf(space.id)).map((t) => t.looseUrlKey));
      const seen = new Set<string>();
      for (const snap of await this.snaps.list(space.id, SEARCH_INDEX_MAX_SNAPSHOTS_PER_SPACE)) {
        for (const t of snap.tabs) {
          const key = looseUrlKey(t.url);
          if (open.has(key) || seen.has(key) || isNewTabUrl(t.url)) continue;
          seen.add(key);
          out.push({ spaceId: space.id, url: t.url, title: t.title, at: snap.at });
        }
      }
    }
    return out;
  }

  static readonly vaultTitle = BRAND.vaultTitle;
}
