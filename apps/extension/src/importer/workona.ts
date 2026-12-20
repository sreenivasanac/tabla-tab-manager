import { SPACE_COLORS, WorkonaExportSchema, isRestorableUrl, type ImportSummary, type Space, type SpaceColor, type SpaceGroup, type TabRecord, type WorkonaWorkspace } from '@tabla/shared-schema';
import { groupFields, spaceFields, tabFields } from '../storage/fields';
import { countDuplicates } from './duplicates';

type New<T> = Omit<T, 'hlc' | 'fieldHlcs'>;
export interface ImportOptions { includeEmptyArchived: boolean; importLegacyResourcesAsTabs: boolean }
export interface ImportPlan { groups: New<SpaceGroup>[]; spaces: New<Space>[]; tabs: New<TabRecord>[]; summary: ImportSummary }

export class InvalidFileError extends Error {}

const WORKONA_APP_URL = /^https?:\/\/(www\.)?workona\.com\/0(\/|$)/i;
const colorOf = (c: string | null | undefined): SpaceColor => ((SPACE_COLORS as readonly string[]).includes(c ?? '') ? (c as SpaceColor) : 'neutral');

/**
 * Turns a Workona `userData-*.json` export into Spaces, sections and tabs. Nothing personal is
 * read: the `User` block, notes and tasks are never touched, and nothing here logs a title or URL.
 * Duplicates are kept as they are; the cleanup preview handles them afterwards.
 */
export function planWorkonaImport(rawJson: string, options: ImportOptions, now: number): ImportPlan {
  let data: unknown;
  try { data = JSON.parse(rawJson); } catch { throw new InvalidFileError('This file is not valid JSON.'); }
  const parsed = WorkonaExportSchema.safeParse(data);
  if (!parsed.success || (!parsed.data.Workspaces && !parsed.data['Archived Workspaces'])) throw new InvalidFileError('This does not look like a Workona export (no "Workspaces" list).');
  const groups: New<SpaceGroup>[] = [];
  const spaces: New<Space>[] = [];
  const tabs: New<TabRecord>[] = [];
  const summary: ImportSummary = { groups: 0, spaces: 0, archivedSpaces: 0, skippedEmptyArchived: 0, tabs: 0, archivedTabs: 0, resourcesSkipped: 0, resourcesImported: 0, droppedWorkonaUrls: 0, rejectedUrls: 0, warnings: { file: 0, chrome: 0 }, duplicates: { strict: 0, loose: 0 } };

  const addSpace = (ws: WorkonaWorkspace, groupId: string | null, archived: boolean, order: number) => {
    type Link = { title?: string | null; url?: string | null };
    const links: Link[] = [...((ws.tabs ?? []) as Link[])];
    const resources = (ws.resources ?? []).flatMap((r) => (r.resources ?? []) as Link[]);
    // Tabs that come from a legacy saved resource keep that origin on the record, so they stay
    // excluded from Kosha after any later move, backup or restore.
    const fromResource = new Set<Link>();
    if (options.importLegacyResourcesAsTabs) { for (const r of resources) { links.push(r); fromResource.add(r); } summary.resourcesImported += resources.length; } else summary.resourcesSkipped += resources.length;
    const kept: Array<Link & { resource?: boolean }> = [];
    for (const l of links) {
      const url = (l.url ?? '').trim();
      if (WORKONA_APP_URL.test(url)) { summary.droppedWorkonaUrls += 1; continue; }
      if (!isRestorableUrl(url)) { summary.rejectedUrls += 1; continue; } // javascript:, data:, chrome://quit and friends
      if (url.startsWith('file:')) summary.warnings.file += 1;
      if (url.startsWith('chrome:')) summary.warnings.chrome += 1;
      kept.push({ title: l.title, url, resource: fromResource.has(l) });
    }
    if (archived && kept.length === 0 && !options.includeEmptyArchived) { summary.skippedEmptyArchived += 1; return; }
    const space = spaceFields(now, { title: (typeof ws.title === 'string' ? ws.title : '').trim() || 'Untitled', groupId, color: archived ? 'neutral' : colorOf(typeof ws.color === 'string' ? ws.color : null), order, state: archived ? 1 : 0 });
    spaces.push(space);
    kept.forEach((l, i) => tabs.push(tabFields(now, space.id, { url: l.url!, title: l.title ?? '', order: i, ...(l.resource ? { importedFrom: 'workona-resource' as const } : {}) })));
    if (archived) { summary.archivedSpaces += 1; summary.archivedTabs += kept.length; } else { summary.spaces += 1; summary.tabs += kept.length; }
  };

  let order = 0;
  for (const g of parsed.data.Workspaces ?? []) {
    const group = groupFields(now, (typeof g.title === 'string' ? g.title : '').trim() || 'Untitled section', groups.length);
    groups.push(group);
    for (const ws of g.workspaces ?? []) addSpace(ws, group.id, false, order++);
  }
  for (const ws of parsed.data['Archived Workspaces'] ?? []) addSpace(ws, null, true, order++);
  summary.groups = groups.length;
  summary.duplicates = countDuplicates(tabs as TabRecord[]);
  return { groups, spaces, tabs, summary };
}
