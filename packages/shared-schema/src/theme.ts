import { z } from 'zod';
import { SCHEMA_VERSION, SPACE_COLORS, type SpaceColor } from './constants';

// ThemeSchemaV1: each of Dark and Light names the eight base colours itself, plus (optionally) the
// ink used on top of the accent and its own Space palette. Every colour is a strict hex or oklch()
// token; the UI applies them only through style.setProperty, never by building CSS text.

export const ColorTokenSchema = z
  .string()
  .regex(/^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|oklch\(\s*(\d+\.?\d*|\.\d+)%?\s+(\d+\.?\d*|\.\d+)\s+(\d+\.?\d*|\.\d+)(deg)?(\s*\/\s*(\d+\.?\d*|\.\d+)%?)?\s*\))$/, 'must be #rrggbb, #rrggbbaa or oklch(l c h)');

const BASE_ROLES = ['sidebar', 'canvas', 'surface', 'surfaceRaised', 'text', 'textMuted', 'border', 'accent'] as const;
export type ThemeRole = (typeof BASE_ROLES)[number];
export const THEME_ROLES = BASE_ROLES;

const baseColors = Object.fromEntries(BASE_ROLES.map((r) => [r, ColorTokenSchema])) as Record<ThemeRole, typeof ColorTokenSchema>;
const SpaceColorsSchema = z.object(Object.fromEntries(SPACE_COLORS.map((c) => [c, ColorTokenSchema])) as Record<SpaceColor, typeof ColorTokenSchema>);
const VariantSchema = z.object({
  ...baseColors,
  /** Text colour on top of `accent`. Left out, it is picked for contrast against the accent. */
  accentInk: ColorTokenSchema.optional(),
  /** Left out, the variant uses Tabla's shared Dark or Light Space palette. */
  spaceColors: SpaceColorsSchema.optional(),
});
// Parsing keeps fields a newer build added, at every level of the theme.
const VariantLoose = VariantSchema.extend({ spaceColors: SpaceColorsSchema.loose().optional() }).loose();

export const THEME_FONTS = ['Inter', 'IBM Plex Sans', 'System UI', 'JetBrains Mono'] as const;
const ThemeShape = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  fontFamily: z.enum(THEME_FONTS),
  fontSizePx: z.number().int().min(12).max(18),
  density: z.enum(['compact', 'comfortable']),
  variants: z.object({ dark: VariantSchema, light: VariantSchema }),
});
const ThemeLoose = ThemeShape.extend({ variants: z.looseObject({ dark: VariantLoose, light: VariantLoose }) }).loose();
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

/** The shared Space palettes: a variant without `spaceColors` uses these. */
const SPACE_DARK: Record<SpaceColor, string> = { red: '#E5534B', purple: '#9D7BEA', orange: '#E8913A', green: '#3FB86B', magenta: '#D95BA8', teal: '#2EB5A8', blue: '#5B8DEF', neutral: '#8B8F98' };
const SPACE_LIGHT: Record<SpaceColor, string> = { red: '#C93A33', purple: '#7550D0', orange: '#C26A12', green: '#22894A', magenta: '#B33A84', teal: '#13867B', blue: '#2F65D2', neutral: '#727780' };

type Palette = Record<ThemeRole, string> & { accentInk: string };
function preset(id: string, name: string, fontFamily: ThemeV1['fontFamily'], dark: Palette, light: Palette): ThemeV1 {
  return { schemaVersion: SCHEMA_VERSION, id, name, fontFamily, fontSizePx: 14, density: 'comfortable', variants: { dark, light } };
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

const INK_DARK = '#101114';
const INK_LIGHT = '#FFFFFF';

/** WCAG relative luminance of a hex colour, or of an oklch() colour from its lightness. */
function luminance(color: string): number {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(color);
  if (hex) {
    const [r, g, b] = [hex[1]!, hex[2]!, hex[3]!].map((h) => {
      const c = parseInt(h, 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  }
  const ok = /^oklch\(\s*(\d+\.?\d*|\.\d+)(%?)/.exec(color);
  if (!ok) return 0;
  const l = Number(ok[1]) / (ok[2] ? 100 : 1);
  return Math.min(1, Math.max(0, l)) ** 3; // OKLab lightness is the cube root of luminance for greys
}
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** The ink (near-black or white) with the higher WCAG contrast against `accent`. */
export function accentInkFor(accent: string): string {
  const l = luminance(accent);
  return contrast(l, luminance(INK_DARK)) >= contrast(l, luminance(INK_LIGHT)) ? INK_DARK : INK_LIGHT;
}

/** The Space palette of a variant: its own, or the shared one for that mode. */
export function themeSpaceColors(theme: ThemeV1, mode: ThemeMode): Record<SpaceColor, string> {
  return theme.variants[mode].spaceColors ?? (mode === 'dark' ? SPACE_DARK : SPACE_LIGHT);
}

/** CSS custom properties for one theme in one mode: the only thing the UI needs to paint. */
export function themeCssVars(theme: ThemeV1, mode: ThemeMode): Record<string, string> {
  const variant = theme.variants[mode];
  const vars: Record<string, string> = {};
  for (const role of BASE_ROLES) vars[CSS_VAR[role]] = variant[role];
  vars[CSS_VAR.accentInk] = variant.accentInk ?? accentInkFor(variant.accent);
  const spaceColors = themeSpaceColors(theme, mode);
  for (const c of SPACE_COLORS) vars[`--sp-${c}`] = spaceColors[c];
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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Import alias for theme files in the T3 Code shape: one flat `colors` palette (for `appearance`,
 * Dark unless it says Light) and `variants.<mode>` holding only what differs. The flat palette
 * fills in whatever a variant leaves out, T3's `accentForeground` becomes `accentInk`, and roles
 * Tabla has no use for are dropped. A theme without top-level `colors` is returned untouched.
 */
export function normalizeThemeImport(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.colors)) return raw;
  const flat = raw.colors;
  const given = isRecord(raw.variants) ? raw.variants : {};
  const variant = (mode: ThemeMode) => {
    const own = isRecord(given[mode]) ? (given[mode] as Record<string, unknown>) : {};
    const out: Record<string, unknown> = {};
    for (const role of BASE_ROLES) out[role] = own[role] ?? flat[role];
    const ink = own.accentInk ?? own.accentForeground ?? flat.accentInk ?? flat.accentForeground;
    if (ink !== undefined) out.accentInk = ink;
    if (own.spaceColors !== undefined) out.spaceColors = own.spaceColors;
    return out;
  };
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 64) : 'Imported theme';
  return {
    schemaVersion: raw.schemaVersion ?? SCHEMA_VERSION,
    id: typeof raw.id === 'string' && raw.id ? raw.id : name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'imported',
    name,
    fontFamily: raw.fontFamily ?? 'Inter',
    fontSizePx: raw.fontSizePx ?? 14,
    density: raw.density ?? 'comfortable',
    variants: { dark: variant('dark'), light: variant('light') },
  };
}

export function parseTheme(raw: unknown): ThemeV1 {
  assertSchemaVersion(raw, 'This theme');
  return ThemeSchemaV1.parse(normalizeThemeImport(raw)) as ThemeV1;
}
