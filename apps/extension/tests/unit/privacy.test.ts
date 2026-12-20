import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SHARE_LINK_HOSTS } from '@tabla/shared-schema';
import { SYNTHETIC_HOST_SUFFIXES } from '../../../../tests/fixtures/synthetic-ui-data';

// The owner's real Workona export, screenshots and keys must never be committed, and every address
// or email in test data must be made up. This fails on any host outside the synthetic allowlist.
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const tracked = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
// Test data, plus anything a design or screenshot folder may hold as text (mockup pages, their data files).
const DATA_FILES = tracked.filter((f) => /^(tests\/fixtures\/|apps\/extension\/tests\/|docs\/design\/|docs\/screenshots\/)/.test(f) && /\.(json|ts|tsx|mjs|js|html|md|svg)$/.test(f));
const ALLOWED_EMAILS = new Set(['test.user@example.com']);
const hostAllowed = (host: string) => SYNTHETIC_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));

describe('privacy of committed files', () => {
  it('tracks no secret, no real export and no reference screenshot', () => {
    const bad = tracked.filter((f) => /(^|\/)\.env(\.|$)/.test(f) && !f.endsWith('.env.example') || /userData-.*\.json$/.test(f) || f.includes('workona-screenshots') || f.includes('.research-local') || /\.pem$/.test(f));
    expect(bad).toEqual([]);
  });

  it('test data only uses synthetic hosts and emails', () => {
    expect(DATA_FILES.length).toBeGreaterThan(10);
    const offenders: string[] = [];
    for (const file of DATA_FILES) {
      const text = readFileSync(`${ROOT}${file}`, 'utf8');
      for (const m of text.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?=[/:'"`?\s)\\]|$)/gi)) {
        const host = m[1]!.toLowerCase();
        // Hosts named in code as part of a rule under test, not as someone's browsing.
        if (!hostAllowed(host) && !['mail.google.com', 'github.com', ...SHARE_LINK_HOSTS].includes(host)) offenders.push(`${file}: ${host}`);
      }
      for (const m of text.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) if (!ALLOWED_EMAILS.has(m[0].toLowerCase())) offenders.push(`${file}: ${m[0]}`);
    }
    expect([...new Set(offenders)]).toEqual([]);
  });

  it('the synthetic Workona fixture is the one from the research notes, byte for byte', () => {
    const doc = readFileSync(`${ROOT}docs/research/04-comet-live-workona-audit.md`, 'utf8');
    const block = /```json\n([\s\S]*?)\n```/.exec(doc.slice(doc.indexOf('### B4. Synthetic test fixture')))![1]!;
    expect(readFileSync(`${ROOT}tests/fixtures/workona-export.synthetic.json`, 'utf8')).toBe(`${block}\n`);
  });

  it('research notes and the harness config are untouched', () => {
    const base = (() => {
      try { execSync('git rev-parse --verify main', { cwd: ROOT, stdio: 'ignore' }); return 'main'; } catch { return 'origin/main'; }
    })();
    expect(execSync(`git diff ${base} -- docs/research .t3/harness.json`, { cwd: ROOT, encoding: 'utf8' })).toBe('');
  });
});
