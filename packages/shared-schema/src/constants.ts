// Every tunable number and brand string for Tabla lives here so the extension, the tests and the
// later phases (Mac companion, sync server) read the same values.

export const SCHEMA_VERSION = 1;

export const BRAND = {
  name: 'Tabla',
  fullName: 'Tabla - Tab Manager',
  repoUrl: 'https://github.com/sreenivasanac/tabla-tab-manager',
  backupRootDir: 'Tabla',
  vaultTitle: 'Tabla — Hidden Tabs (Safe to Close)',
  clientId: 'tabla-extension/0.1.0',
} as const;

export const DEFAULT_APPEARANCE = 'dark' as const;
export const DEFAULT_THEME_ID = 'workona-slate';

// Snapshots (`versions` store)
export const MAX_SNAPSHOTS_PER_SPACE = 500;
export const MAX_SNAPSHOTS_GLOBAL = 500;
export const GLOBAL_SNAPSHOT_SPACE_ID = 'global';
export const SNAPSHOT_CHECKPOINT_INTERVAL = 25;
export const SNAPSHOT_COALESCE_MIN = 5;
export const SNAPSHOT_COALESCE_DELTA_TABS = 3;
export const SEARCH_INDEX_MAX_SNAPSHOTS_PER_SPACE = 20;

export const UNDO_RETENTION_DAYS = 7;
export const UNDO_TOAST_MS = 8000;

// Mass-shrink guard: compared against materialized (loaded) tabs only.
export const MASS_SHRINK_PERCENT = 0.3;
export const MASS_SHRINK_ABS_TABS = 20;
// Below this many loaded tabs the percentage rule is noise (closing 1 of 3 tabs is 33%).
export const MASS_SHRINK_MIN_TABS = 6;

export const SWITCH_FENCE_SETTLE_MS = 400;
export const STARTUP_QUIET_MS = 4000;
export const STARTUP_MAX_MS = 10_000;
export const NEW_WINDOW_CLASSIFY_FIRST_MS = 1000;
export const NEW_WINDOW_CLASSIFY_MS = 4000;
export const SAVE_DEBOUNCE_MS = 1500;
export const SWITCH_QUEUE_WATCHDOG_MS = 30_000;
export const SHUTDOWN_FREEZE_MS = 30_000;
export const SHUTDOWN_EARLY_CHECK_MS = 1500;
export const UI_INTENT_MAX_AGE_MS = 10_000;

export const REBIND_MIN_OVERLAP = 3;
export const REBIND_CONTAINMENT = 0.8;
export const REBIND_COVERAGE = 0.5;
export const REBIND_POST_BOOT_COVERAGE = 0.8;

export const VAULT_MAX_LIVE_SPACES = 5;
export const VAULT_MAX_LIVE_TABS = 150;
export const PARKED_SOUND_GRACE_MIN = 5;
// Zero-width joiner suffix that marks Tabla's parked tab group without showing in its title.
export const PARKED_GROUP_MARKER = '\u200d';
export const LAZY_MATERIALIZE_THRESHOLD = 30;
export const LAZY_MATERIALIZE_NEIGHBORS = 15;
export const DRAG_LOCK_RETRY_MS = [100, 200, 300] as const;
export const HOME_TAB_REPIN_MAX = 2;
export const HOME_TAB_REPIN_WINDOW_MS = 10_000;

export const BACKUP_INTERVAL_MIN = 60;
export const BACKUP_DAILY_RETENTION = 14;
export const UNINSTALL_URL_MAX = 1023;

/** Hosts that serve Tabla share links (`/s/<token>#k=<key>`); the key part is never stored. */
export const SHARE_LINK_HOSTS = ['tabla.pragnyalabs.com'] as const;

export const MAX_URL_LENGTH = 8192;
export const MAX_TITLE_LENGTH = 2048;

export const SPACE_COLORS = ['red', 'purple', 'orange', 'green', 'magenta', 'teal', 'blue', 'neutral'] as const;
export type SpaceColor = (typeof SPACE_COLORS)[number];

export const ALARM = {
  backup: 'tabla:backup',
  startupDeadline: 'tabla:startup-deadline',
  shutdownDeadline: 'tabla:shutdown-deadline',
  parkedGrace: 'tabla:parked-grace',
  prune: 'tabla:prune',
} as const;

export const LOCK = {
  commit: 'tabla:commit',
  win: (windowId: number) => `tabla:win:${windowId}`,
  /** Reserves a Space while a window is switching to it, so it cannot be opened twice at once. */
  space: (spaceId: string) => `tabla:space:${spaceId}`,
} as const;
