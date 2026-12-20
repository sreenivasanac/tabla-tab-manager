import { z } from 'zod';
import { SCHEMA_VERSION, SPACE_COLORS, type SpaceColor } from './constants';

// ThemeSchemaV1: eight base colours (flat, T3 Code compatible) plus per-variant Dark/Light
// overrides and the Space palette. Every colour is a strict hex or oklch() token; the UI applies
// them only through style.setProperty, never by building CSS text.

export const ColorTokenSchema = z
  .string()
  .regex(/^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|oklch\(\s*(\d+\.?\d*|\.\d+)%?\s+(\d+\.?\d*|\.\d+)\s+(\d+\.?\d*|\.\d+)(deg)?(\s*\/\s*(\d+\.?\d*|\.\d+)%?)?\s*\))$/, 'must be #rrggbb, #rrggbbaa or oklch(l c h)');

const BASE_ROLES = ['sidebar', 'canvas', 'surface', 'surfaceRaised', 'text', 'textMuted', 'border', 'accent'] as const;
export type ThemeRole = (typeof BASE_ROLES)[number];
export const THEME_ROLES = BASE_ROLES;

const baseColors = Object.fromEntries(BASE_ROLES.map((r) => [r, ColorTokenSchema])) as Record<ThemeRole, typeof ColorTokenSchema>;
const SpaceColorsSchema = z.object(Object.fromEntries(SPACE_COLORS.map((c) => [c, ColorTokenSchema])) as Record<SpaceColor, typeof ColorTokenSchema>);
const VariantSchema = z.object({
  ...(Object.fromEntries(BASE_ROLES.map((r) => [r, ColorTokenSchema.optional()])) as Record<ThemeRole, z.ZodOptional<typeof ColorTokenSchema>>),
  /** Text colour on top of `accent`. */
  accentInk: ColorTokenSchema.optional(),
  spaceColors: SpaceColorsSchema,
});
// Parsing keeps fields a newer build added, at every level of the theme.
const VariantLoose = VariantSchema.loose();

export const THEME_FONTS = ['Inter', 'IBM Plex Sans', 'System UI', 'JetBrains Mono'] as const;
const ThemeShape = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  fontFamily: z.enum(THEME_FONTS),
  fontSizePx: z.number().int().min(12).max(18),
  density: z.enum(['compact', 'comfortable']),
  colors: z.object(baseColors),
  variants: z.object({ dark: VariantSchema, light: VariantSchema }),
});
const ThemeLoose = ThemeShape.extend({ colors: z.looseObject(baseColors), variants: z.looseObject({ dark: VariantLoose, light: VariantLoose }) }).loose();
export const ThemeSchemaV1 = ThemeLoose;
export type ThemeV1 = z.infer<typeof ThemeShape>;
export type ThemeMode = 'dark' | 'light';
export type Appearance = ThemeMode | 'system';

export const FONT_STACKS: Record<(typeof THEME_FONTS)[number], string> = {
  Inter: '"Inter", system-ui, sans-serif',
  'IBM Plex Sans': '"IBM Plex Sans", system-ui, sans-serif',
  'System UI': 'system-ui, -apple-system, "Segoe UI", sans-serif',
  'JetBrains Mono': '"JetBrains Mono", ui-monospace, monospace',
};

const SPACE_DARK: Record<SpaceColor, string> = { red: '#E5534B', purple: '#9D7BEA', orange: '#E8913A', green: '#3FB86B', magenta: '#D95BA8', teal: '#2EB5A8', blue: '#5B8DEF', neutral: '#8B8F98' };
const SPACE_LIGHT: Record<SpaceColor, string> = { red: '#C93A33', purple: '#7550D0', orange: '#C26A12', green: '#22894A', magenta: '#B33A84', teal: '#13867B', blue: '#2F65D2', neutral: '#727780' };

type Palette = Record<ThemeRole, string> & { accentInk: string };
function preset(id: string, name: string, fontFamily: ThemeV1['fontFamily'], dark: Palette, light: Palette): ThemeV1 {
  const { accentInk: _ink, ...colors } = dark;
  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    name,
    fontFamily,
    fontSizePx: 14,
    density: 'comfortable',
    colors,
    variants: { dark: { ...dark, spaceColors: SPACE_DARK }, light: { ...light, spaceColors: SPACE_LIGHT } },
  };
}

// The six built-in themes, as approved in the design-v2 mockups.
export const BUILT_IN_THEMES: readonly ThemeV1[] = [
  preset('workona-slate', 'Workona Slate', 'Inter',
    { sidebar: '#2A2E38', canvas: '#1F2023', surface: '#151618', surfaceRaised: '#25272C', text: '#ECEDF0', textMuted: '#A1A6B1', border: '#33363E', accent: '#7F8CFF', accentInk: '#0E1030' },
    { sidebar: '#E9ECF2', canvas: '#F5F6F8', surface: '#FFFFFF', surfaceRaised: '#FFFFFF', text: '#1C1F26', textMuted: '#525865', border: '#DFE2E8', accent: '#4B57D1', accentInk: '#FFFFFF' }),
  preset('warm-studio', 'Warm Studio', 'IBM Plex Sans',
    { sidebar: '#2B241F', canvas: '#1E1A17', surface: '#16130F', surfaceRaised: '#2C2520', text: '#F2EADF', textMuted: '#B8AA9A', border: '#3B322A', accent: '#E3A857', accentInk: '#241706' },
    { sidebar: '#EFE6DA', canvas: '#F8F3EC', surface: '#FFFDF9', surfaceRaised: '#FFFFFF', text: '#2A221B', textMuted: '#5B4F44', border: '#E3D8CA', accent: '#A85F12', accentInk: '#FFFFFF' }),
  preset('crisp-monochrome', 'Crisp Monochrome', 'Inter',
    { sidebar: '#0F0F10', canvas: '#141415', surface: '#0A0A0B', surfaceRaised: '#1C1C1E', text: '#F4F4F5', textMuted: '#A3A3A8', border: '#2A2A2D', accent: '#F4F4F5', accentInk: '#0A0A0B' },
    { sidebar: '#F6F6F7', canvas: '#FFFFFF', surface: '#FFFFFF', surfaceRaised: '#FFFFFF', text: '#0B0B0C', textMuted: '#5C5C63', border: '#E4E4E7', accent: '#0B0B0C', accentInk: '#FFFFFF' }),
  preset('clawd-terracotta', 'Clawd Terracotta', 'System UI',
    { sidebar: '#1F1F1F', canvas: '#191919', surface: '#141414', surfaceRaised: '#262626', text: '#ECE8E2', textMuted: '#A9A39B', border: '#302E2C', accent: '#D97757', accentInk: '#1F0E07' },
    { sidebar: '#F1EEE9', canvas: '#FAF9F6', surface: '#FFFFFF', surfaceRaised: '#FFFFFF', text: '#1F1E1C', textMuted: '#57524C', border: '#E4DFD8', accent: '#B85A3A', accentInk: '#FFFFFF' }),
  preset('tokyo-night', 'Tokyo Night', 'Inter',
    { sidebar: '#16161E', canvas: '#1A1B26', surface: '#13141C', surfaceRaised: '#232433', text: '#C0CAF5', textMuted: '#9099C4', border: '#292E42', accent: '#7AA2F7', accentInk: '#0F1530' },
    { sidebar: '#D6D8E1', canvas: '#E1E2E7', surface: '#F3F3F6', surfaceRaised: '#FFFFFF', text: '#343B58', textMuted: '#4A5172', border: '#C8CAD6', accent: '#2E61C9', accentInk: '#FFFFFF' }),
  preset('kanagawa', 'Kanagawa', 'IBM Plex Sans',
    { sidebar: '#17171E', canvas: '#1F1F28', surface: '#16161D', surfaceRaised: '#2A2A37', text: '#DCD7BA', textMuted: '#A6A396', border: '#2E2E3C', accent: '#DCD7BA', accentInk: '#1F1F28' },
    { sidebar: '#E7DEB4', canvas: '#F2ECBC', surface: '#F7F2CF', surfaceRaised: '#FBF7DD', text: '#43436C', textMuted: '#4F4C66', border: '#D8CF9F', accent: '#4D699B', accentInk: '#FFFFFF' }),
];

export function builtInTheme(id: string): ThemeV1 {
  return BUILT_IN_THEMES.find((t) => t.id === id) ?? BUILT_IN_THEMES[0]!;
}

const CSS_VAR: Record<ThemeRole | 'accentInk', string> = {
  sidebar: '--sidebar', canvas: '--canvas', surface: '--surface', surfaceRaised: '--surface-raised',
  text: '--text', textMuted: '--text-muted', border: '--border', accent: '--accent', accentInk: '--accent-ink',
};

/** Picks black or white ink for a hex accent when a theme does not name one. */
function inkFor(color: string): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(color);
  if (!m) return '#FFFFFF';
  const [r, g, b] = [m[1]!, m[2]!, m[3]!].map((h) => parseInt(h, 16) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.6 ? '#101114' : '#FFFFFF';
}

/** CSS custom properties for one theme in one mode: the only thing the UI needs to paint. */
export function themeCssVars(theme: ThemeV1, mode: ThemeMode): Record<string, string> {
  const variant = theme.variants[mode];
  const vars: Record<string, string> = {};
  for (const role of BASE_ROLES) vars[CSS_VAR[role]] = variant[role] ?? theme.colors[role];
  vars[CSS_VAR.accentInk] = variant.accentInk ?? inkFor(vars[CSS_VAR.accent]!);
  for (const c of SPACE_COLORS) vars[`--sp-${c}`] = variant.spaceColors[c];
  vars['--font-ui'] = FONT_STACKS[theme.fontFamily];
  vars['--font-size'] = `${theme.fontSizePx}px`;
  const dark = mode === 'dark';
  vars['--mode-shadow'] = dark ? '0 12px 32px rgba(0,0,0,.5),0 2px 6px rgba(0,0,0,.35)' : '0 12px 32px rgba(20,24,31,.16),0 2px 6px rgba(20,24,31,.08)';
  vars['--scrim'] = dark ? 'rgba(0,0,0,.55)' : 'rgba(20,24,31,.3)';
  vars['--status-open'] = dark ? '#4CC37A' : '#1E7A43';
  vars['--status-warn'] = dark ? '#E8B04B' : '#8F5C06';
  vars['--status-danger'] = dark ? '#F07067' : '#B3261E';
  return vars;
}

export class SchemaVersionError extends Error {
  constructor(public readonly found: unknown, what: string) {
    super(`${what} was written by a newer Tabla (schema ${String(found)}). This build reads schema ${SCHEMA_VERSION}. Nothing was changed.`);
    this.name = 'SchemaVersionError';
  }
}

/** Refuses payloads from a newer major schema before any other validation runs. */
export function assertSchemaVersion(payload: unknown, what: string): void {
  const v = (payload as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (typeof v === 'number' && v > SCHEMA_VERSION) throw new SchemaVersionError(v, what);
}

export function parseTheme(raw: unknown): ThemeV1 {
  assertSchemaVersion(raw, 'This theme');
  return ThemeSchemaV1.parse(raw) as ThemeV1;
}
