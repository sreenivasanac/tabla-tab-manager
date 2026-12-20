import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST_NAME, PINNED_EXTENSION_ID } from '@tabla/shared-schema';
import { expect, state, stopWorker, type Tabla } from './fixtures';

// Native Messaging in tests. Chromium reads host manifests from <profile>/NativeMessagingHosts, so
// a test registers a host for its own throwaway profile only: nothing on this Mac is touched, and
// the companion it starts uses a temporary data folder and socket, never the installed app's.

const COMPANION_DIR = fileURLToPath(new URL('../../../macos-companion/', import.meta.url));
/** Where SwiftPM put the binaries (`swift build`), or null when they have not been built. */
export function swiftBin(): string | null {
  for (const dir of ['.build/out/Products/Debug', '.build/debug', '.build/out/Products/Release', '.build/release']) {
    if (['TablaCompanion', 'tabla-bridge', 'tabla-mcp'].every((b) => existsSync(join(COMPANION_DIR, dir, b)))) return join(COMPANION_DIR, dir);
  }
  return null;
}

/** Registers `command` (a shell line that runs the host) as the Tabla host for this test's browser profile. */
function register(t: Tabla, command: string): void {
  const dir = join(t.profile, 'NativeMessagingHosts');
  mkdirSync(dir, { recursive: true });
  // Chrome starts the host with its own arguments (the calling origin); a wrapper keeps ours in front.
  const wrapper = join(t.profile, 'tabla-test-host.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${command}\n`);
  chmodSync(wrapper, 0o755);
  writeFileSync(join(dir, `${NATIVE_HOST_NAME}.json`), JSON.stringify({ name: NATIVE_HOST_NAME, description: 'Tabla test host', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${PINNED_EXTENSION_ID}/`] }));
}

/** Waits until the extension reports the Mac app connected. A fresh worker connects at once instead of waiting out its backoff. */
export async function connected(t: Tabla): Promise<void> {
  await stopWorker(t);
  await expect.poll(async () => (await state(t)).runtime.companion.state, { timeout: 30_000 }).toBe('connected');
}

export interface Scenario {
  capabilities: { foundationModels: boolean; localEmbeddings: boolean; jevConfigured: boolean; byoLlmConfigured: boolean; icloudAvailable: boolean };
  name?: string;
  classify?: Record<string, unknown>;
  moves?: Array<{ titleIncludes: string; toSpaceTitle: string; rationale: string }>;
  semantic?: Record<string, string[]>;
  folderSync?: Record<string, unknown>;
  nativeBackup?: Record<string, unknown>;
}

/** A scripted host with fixed answers, for UI states. */
export async function useFakeHost(t: Tabla, scenario: Scenario): Promise<void> {
  const file = join(t.profile, 'tabla-test-scenario.json');
  writeFileSync(file, JSON.stringify(scenario));
  register(t, `"${process.execPath}" "${fileURLToPath(new URL('./fake-host.mjs', import.meta.url))}" "${file}"`);
  await connected(t);
}

export interface RealCompanion {
  home: string;
  socket: string;
  env: NodeJS.ProcessEnv;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** `TablaCompanion --dump`, parsed. */
  dump(): any;
  cleanUp(): Promise<void>;
}

/** The real tabla-bridge and TablaCompanion, on a temporary data folder and socket. */
export function useRealCompanion(t: Tabla, bin: string): RealCompanion {
  // A Unix socket path is short: keep it under /tmp, not the long temporary folder.
  const home = mkdtempSync('/tmp/tabla-e2e-');
  const socket = join(home, 'b.sock');
  const env = { ...process.env, TABLA_HOME: home, TABLA_SOCKET_PATH: socket };
  register(t, `env TABLA_HOME="${home}" TABLA_SOCKET_PATH="${socket}" "${join(bin, 'tabla-bridge')}"`);
  let child: ChildProcess | undefined;
  const stop = async () => {
    const running = child;
    child = undefined;
    if (!running || running.exitCode !== null) return;
    await new Promise<void>((resolve) => { running.once('exit', () => resolve()); running.kill('SIGTERM'); setTimeout(() => running.kill('SIGKILL'), 5_000).unref(); });
  };
  return {
    home, socket, env,
    async start() {
      child = spawn(join(bin, 'TablaCompanion'), ['--serve'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('TablaCompanion --serve did not start')), 20_000);
        // The word can arrive split across two chunks: what has been printed so far is kept and searched whole.
        let printed = '';
        child!.stdout!.on('data', (d: Buffer) => { printed += d.toString(); if (printed.includes('serving')) { clearTimeout(timer); resolve(); } });
        child!.once('exit', (code) => { clearTimeout(timer); reject(new Error(`TablaCompanion exited with ${code}`)); });
      });
    },
    stop,
    dump: () => JSON.parse(execFileSync(join(bin, 'TablaCompanion'), ['--dump'], { env, encoding: 'utf8' })),
    async cleanUp() { await stop(); rmSync(home, { recursive: true, force: true }); },
  };
}
