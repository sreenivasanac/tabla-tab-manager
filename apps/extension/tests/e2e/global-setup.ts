import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Every run tests a fresh production build of the extension. */
export default function globalSetup(): void {
  execSync('pnpm exec wxt build', { cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: 'inherit' });
}
