import { defineConfig } from 'wxt';

// Public half of the extension's RSA key. Pinning it gives the same extension ID on every machine,
// which Phase 2's Native Messaging host manifest needs. The private .pem is never committed.
const MANIFEST_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA7KUcjiSRMmH2NV2g85DB450KZq7Orl6QlB+loABZ6tvNhK6qIsm3ZCtmkh+yNdQt6lWnJZKPGr8QzGe93ZujaUy6YPkXjFeRzNhWqdeJFOFIhz19WjHyRxJBD4jEa2snz3AjUPJ0PikhwYcUwX47tC9mSDJefmJHxqFXtX3yWzsziq8JJ7fFvoz4gaZajJ1l1CmgTrrJ1Hbah7qdKESM08Fv2qRtm+DRYSopH6lFU1tNxD/0IL792NWOp41CYK0BYzXFzmB+zyLw0SvqyMvGT1/UfkvX3AAZkmBXEUDT/ZvT/3pguPiugwx+QU1zCgxWvimvp3WrKJJL+DWgRVq7ewIDAQAB';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  hooks: {
    // states.html is the development-only page that shows every UI state side by side with fixtures.
    // A production build (`wxt build`, mode production) never ships it.
    'entrypoints:resolved': (wxt, entrypoints) => {
      if (wxt.config.mode !== 'production') return;
      const i = entrypoints.findIndex((e) => e.name === 'states');
      if (i >= 0) entrypoints.splice(i, 1);
    },
  },
  manifest: {
    name: 'Tabla - Tab Manager',
    short_name: 'Tabla',
    description: 'Local-first tab and workspace manager: one Space per window, zero tab loss.',
    key: MANIFEST_KEY,
    minimum_chrome_version: '130',
    action: { default_title: 'Tabla - Tab Manager' },
    // `downloads` writes the local backup files. Tabla does not ask for `downloads.ui` (it never
    // changes Chrome's download UI) or for `history`.
    // `nativeMessaging` reaches the optional Mac companion (com.pragnyalabs.tabla); without it installed nothing happens.
    // `identity` runs the Google sign-in for Drive sync (launchWebAuthFlow with the person's own client ID).
    // `scripting` registers the share-page script for a self-hosted server's /s/* pages; the built-in
    // host's script comes from entrypoints/share-bridge.content.ts.
    permissions: ['sidePanel', 'tabs', 'tabGroups', 'storage', 'unlimitedStorage', 'downloads', 'offscreen', 'alarms', 'favicon', 'nativeMessaging', 'identity', 'scripting'],
    // No site access by default. One origin is asked for, inside the click, when the person saves a
    // Claude key (api.anthropic.com), a Jev key (api.typesafe.ai) or their Kosha server's address.
    optional_host_permissions: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'],
    commands: {
      'universal-search': { suggested_key: { default: 'Alt+S' }, description: 'Search tabs and spaces' },
      'quick-switcher': { suggested_key: { default: 'Alt+A' }, description: 'Switch space' },
      'new-space': { suggested_key: { default: 'Alt+N' }, description: 'New space' },
      'quick-save-move': { suggested_key: { default: 'Alt+T', mac: 'Alt+D' }, description: 'Move the current tab to a space' },
      'close-space': { description: 'Close the current space' },
      'open-manager': { description: 'Open Tabla' },
      'collapse-other-groups': { description: 'Collapse the other tab groups' },
    },
    // No web_accessible_resources: Tabla's own pages read /_favicon/ through the `favicon` permission.
    // Exposing it to web pages would let any site probe this (fixed) extension id for visited addresses.
  },
});
