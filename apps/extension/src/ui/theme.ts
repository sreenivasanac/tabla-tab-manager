import { BUILT_IN_THEMES, builtInTheme, themeCssVars, type Appearance, type ThemeConfig, type ThemeMode, type ThemeV1 } from '@tabla/shared-schema';

export const activeTheme = (cfg: ThemeConfig | undefined): ThemeV1 => cfg?.customTheme ?? builtInTheme(cfg?.presetId ?? BUILT_IN_THEMES[0]!.id);

export function resolveMode(appearance: Appearance): ThemeMode {
  if (appearance !== 'system') return appearance;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

/** Applies a theme by setting CSS custom properties only: theme values never become CSS text. */
export function applyTheme(cfg: ThemeConfig | undefined, appearance: Appearance): ThemeMode {
  const theme = activeTheme(cfg);
  const mode = resolveMode(appearance);
  const root = document.documentElement;
  for (const [name, value] of Object.entries(themeCssVars(theme, mode))) root.style.setProperty(name, value);
  root.style.colorScheme = mode;
  root.dataset.mode = mode;
  root.dataset.density = theme.density;
  return mode;
}

/** Home Tab favicon: a rounded tile in the Space's colour with its first letter (neutral for Unsaved). */
export function setSpaceFavicon(title: string | undefined, color: string, ink: string): void {
  const link = document.getElementById('favicon') as HTMLLinkElement | null;
  if (!link) return;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(4, 4, 56, 56, 14);
  ctx.fill();
  ctx.fillStyle = ink;
  ctx.font = '600 38px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(([...(title ?? 'T').trim()][0] ?? 'T').toUpperCase(), 32, 35);
  link.href = canvas.toDataURL('image/png');
  link.dataset.letter = ([...(title ?? 'T').trim()][0] ?? 'T').toUpperCase();
  link.dataset.color = color;
}
