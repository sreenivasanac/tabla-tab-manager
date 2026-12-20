import type { Engine } from './engine';

const UI_COMMANDS = new Set(['universal-search', 'quick-switcher', 'new-space', 'quick-save-move', 'open-manager']);

/**
 * Connects browser events to the engine. Listeners are registered synchronously, at the top of the
 * service worker, so an event that wakes the worker is never missed.
 */
export function wire(engine: Engine): void {
  const c = engine.c;
  const run = (name: string, fn: () => unknown) => { Promise.resolve().then(fn).catch((err) => engine.p.log(`handler ${name} failed`, err)); };
  c.runtime.onStartup.addListener(() => { run('startup', () => engine.onStartup()); run('share bridge', () => engine.onInstalledOrStartup()); });
  // First run is decided by the database, not this event; an update only puts run-time registrations back.
  c.runtime.onInstalled.addListener(() => run('share bridge', () => engine.onInstalledOrStartup()));
  c.runtime.onConnect.addListener((port) => engine.onConnect(port));
  // The sender always goes with the message: the engine decides what a page outside Tabla may ask.
  c.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Messages for the offscreen document pass through here too and are not the engine's to answer.
    if ((message as { target?: string } | null)?.target === 'offscreen') return false;
    void engine.handleMessage(message, { id: sender?.id, origin: sender?.origin, url: sender?.url ?? sender?.tab?.url }).then(sendResponse);
    return true;
  });
  c.tabs.onCreated.addListener((tab) => engine.onTabCreated(tab));
  c.tabs.onUpdated.addListener((id, change, tab) => engine.onTabUpdated(id, change, tab));
  c.tabs.onRemoved.addListener((id, info) => engine.onTabRemoved(id, info));
  c.tabs.onMoved.addListener((id, info) => engine.onTabMoved(id, info));
  c.tabs.onAttached.addListener((id, info) => engine.onTabAttached(id, info));
  c.tabs.onDetached.addListener((id, info) => engine.onTabDetached(id, info));
  c.tabs.onActivated.addListener((info) => engine.onTabActivated(info));
  c.tabs.onReplaced.addListener((added, removed) => engine.onTabReplaced(added, removed));
  c.windows.onCreated.addListener((win) => engine.onWindowCreated(win));
  c.windows.onRemoved.addListener((id) => engine.onWindowRemoved(id));
  c.windows.onFocusChanged.addListener((id) => engine.onWindowFocusChanged(id));
  c.tabGroups.onUpdated.addListener((group) => engine.onTabGroupUpdated(group));
  c.alarms.onAlarm.addListener((alarm) => engine.onAlarm(alarm));
  c.commands.onCommand.addListener((command, tab) => {
    // Side Panel mode: open() must run inside the keypress, before any await. In Home Tab mode
    // the panel is disabled, so this call fails quietly and the Home Tab is focused instead.
    // Only commands that show Tabla's interface open the panel; close-space and collapse-other-groups do not.
    if (tab?.windowId !== undefined && UI_COMMANDS.has(command)) void c.sidePanel.open({ windowId: tab.windowId }).catch(() => undefined);
    return engine.onCommand(command, tab);
  });
  c.action.onClicked.addListener((tab) => engine.onActionClicked(tab));
  c.downloads.onChanged.addListener((delta) => engine.onDownloadChanged(delta));
  // A site permission taken away in the browser's settings: the key that needed it is shown as "Permission removed".
  c.permissions?.onRemoved.addListener(() => run('permissions', () => engine.onPermissionsRemoved()));
  c.permissions?.onAdded?.addListener(() => run('permissions', () => engine.onPermissionsAdded()));
  void engine.start();
}
