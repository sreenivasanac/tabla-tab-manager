# Tabla design notes

The approved direction is "Familiar (Workona, modernised)": Workona's layout and menus, a single Tabs column, dark by default. The source of truth in code is `apps/extension/src/ui/base.css` (copied from the approved mockups) and the six themes in `packages/shared-schema/src/theme.ts`.

## Rules

- Normal sentence case everywhere. No `text-transform` in any stylesheet; a browser test fails if one appears.
- Colour comes only from `ThemeSchemaV1` tokens. Each mode supplies eight base colours (sidebar, canvas, surface, raised surface, text, muted text, border, accent), plus optional `accentInk` (WCAG auto-contrast fallback) and optional `spaceColors` overrides (defaulting to the shared eight Space colours); hover, selected and chip shades are derived with `color-mix`.
- Theme values are applied with `style.setProperty`, never by building CSS text, and each value must match a strict hex or `oklch()` pattern.
- A change that departs from Workona's layout, menus or interactions needs the owner's approval with screenshots.

## Layout

- Sidebar 240 px: Open, Unsaved (when there is any), the All / Work / Knowledge filter, Spaces. Below 640 px it becomes a drawer.
- A 3 px bar in the active Space's colour runs along the top edge. Active and hovered rows carry a 4 px left bar in the Space's colour.
- Header: search pill (hints for both the search and the command palette shortcut), save state, Space menu. Title 27 px / 600.
- Tabs card: max width 960 px, rows 40 px (46 px in the side panel, 34 px in compact density).
- Radius 6 px controls, 8 px cards, 10 to 12 px overlays. Motion 140 ms ease-out, 180 ms for overlays, off under `prefers-reduced-motion`.
- Type: Inter by default; IBM Plex Sans, System UI and JetBrains Mono selectable. IBM Plex Mono 11 px for shortcut hints. Sizes 13, 14, 15.

## Themes

Workona Slate (default), Warm Studio, Crisp Monochrome, Clawd Terracotta, Tokyo Night, Kanagawa. Each has Dark and Light.

## Approved departures from Workona

Search pill in the header as in Workona (chosen over a sidebar field); no Tabs / Notes sub-navigation; no Share button in the Space header; Space menu with `Share space…` (it opens the share dialog, and is the only way in) and Space type added, without description, property fields and templates; profile menu reduced to appearance, theme, settings, shortcuts, import and backup status; tab counts on Space rows; an Unsaved section; Work / Knowledge.

## Built differently from the mockups

- The Undo toast sits at the bottom left of the main pane, not over the sidebar footer.
- "Close all tabs" in the Tabs menu shows no shortcut: `Alt+W` closes the Space (its tabs stay saved), which is a different action.
- Section headers show their menu button on hover or focus.
- Drag-and-drop tab reordering (`⋮⋮` handle wired to `REORDER_TABS`) and dragging tabs onto a Space or `+` in the sidebar are built.
