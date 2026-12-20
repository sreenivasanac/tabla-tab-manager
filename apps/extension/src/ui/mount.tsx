import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/600.css';
import './base.css';
import './app.css';
import './phase2.css';
import './phase3.css';
import { createRoot } from 'react-dom/client';
import { BUILT_IN_THEMES } from '@tabla/shared-schema';
import { TablaApp } from './App';
import { startStore, type Host } from './store';
import { applyTheme } from './theme';

/** Mounts the one shared app root. `home.html` and `sidepanel.html` both call this. */
export function mountTabla(host: Host): void {
  // Paint the default theme at once so the first frame is not unstyled; the real one follows with state.
  applyTheme({ presetId: BUILT_IN_THEMES[0]!.id }, 'dark');
  document.documentElement.dataset.host = host;
  createRoot(document.getElementById('root')!).render(<TablaApp />);
  void startStore(host);
}
