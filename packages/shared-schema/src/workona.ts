import { z } from 'zod';

// Lenient schema for Workona's `userData-*.json` export. Anything Tabla does not import (User,
// notes, tasks, My Tasks) is accepted in any shape and ignored, so an odd export never fails.

const Link = z.looseObject({ title: z.string().nullish(), url: z.string().nullish() });
const ResourceSection = z.looseObject({ title: z.string().nullish(), resources: z.array(Link).nullish() });

export const WorkonaWorkspaceSchema = z.looseObject({
  title: z.string().nullish(),
  color: z.string().nullish(),
  tabs: z.array(Link).nullish(),
  resources: z.array(ResourceSection).nullish(),
  notes: z.unknown().optional(),
  tasks: z.unknown().optional(),
});
export type WorkonaWorkspace = z.infer<typeof WorkonaWorkspaceSchema>;

export const WorkonaExportSchema = z.looseObject({
  User: z.unknown().optional(),
  Workspaces: z.array(z.looseObject({ title: z.string().nullish(), workspaces: z.array(WorkonaWorkspaceSchema).nullish() })).nullish(),
  'Archived Workspaces': z.array(WorkonaWorkspaceSchema).nullish(),
  'My Tasks': z.unknown().optional(),
});
export type WorkonaExport = z.infer<typeof WorkonaExportSchema>;
