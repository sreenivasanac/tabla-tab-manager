// A stand-in for tabla-bridge + the Mac app, for UI tests that need fixed answers. It speaks
// Chrome's Native Messaging framing on stdio, keeps the library the extension sends it, and answers
// AI and search requests from a scenario file (its first argument). Never used outside tests.
import { readFileSync } from 'node:fs';

const scenario = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const library = { spaces: new Map(), tabs: new Map() };
const transfers = new Map();

function send(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}

const live = (rows) => [...rows.values()].filter((r) => r.state === 0);
const spaceByTitle = (title) => live(library.spaces).find((s) => s.title === title);

function handle(m) {
  if (m.type === 'hello') return send({ protocolVersion: 1, type: 'hello', role: 'companion', schemaVersion: 1, deviceId: 'companion', profileLabel: 'Tabla Companion', capabilities: scenario.capabilities, version: '0.2.0' });
  if (m.type === 'chunk.begin') return void transfers.set(m.transferId, []);
  if (m.type === 'chunk.data') return void (transfers.get(m.transferId)[m.index] = Buffer.from(m.dataB64, 'base64'));
  if (m.type === 'chunk.commit') { const whole = Buffer.concat(transfers.get(m.transferId)); transfers.delete(m.transferId); send({ type: 'chunk.ack', transferId: m.transferId }); return handle(JSON.parse(whole.toString('utf8'))); }
  if (!m.id || m.type === 'reply' || m.type === 'mcp.response' || m.type === 'error') return;
  const reply = (payload) => send({ type: 'reply', id: m.id, payload });
  const p = m.payload ?? {};
  switch (m.type) {
    case 'library.syncSnapshot':
      library.spaces = new Map(p.backup.spaces.map((s) => [s.id, s]));
      library.tabs = new Map(p.backup.tabs.map((t) => [t.id, t]));
      return reply({ libraryHlc: p.libraryHlc, sha256: 'fake-host' });
    case 'library.delta':
      for (const item of p.items) {
        const rows = item.entityType === 'space' ? library.spaces : item.entityType === 'tab' ? library.tabs : null;
        if (rows) rows.set(item.entityId, { ...rows.get(item.entityId), ...item.payload, id: item.entityId, state: item.state });
      }
      return reply({ applied: p.items.length });
    case 'status.get':
      return reply({ version: '0.2.0', capabilities: scenario.capabilities, profiles: 1, folderSync: scenario.folderSync ?? { mode: 'off' }, nativeBackup: scenario.nativeBackup ?? {}, embeddings: { indexed: library.tabs.size, total: library.tabs.size } });
    case 'ai.suggestSpaceName': return reply({ title: scenario.name, provider: 'apple-intelligence' });
    case 'ai.classifySpace': return reply(scenario.classify ?? { skipped: 'guardrail', provider: 'apple-intelligence' });
    case 'ai.suggestMoves':
    case 'ai.reorganize': {
      const moves = [];
      for (const rule of scenario.moves ?? []) {
        const to = spaceByTitle(rule.toSpaceTitle);
        if (!to) continue;
        for (const t of live(library.tabs)) if (t.spaceId === p.spaceId && t.title.includes(rule.titleIncludes)) moves.push({ tabId: t.id, fromSpaceId: p.spaceId, toSpaceId: to.id, rationale: rule.rationale, confidence: 0.9 });
      }
      return reply({ moves, provider: 'apple-intelligence' });
    }
    case 'search.semantic': {
      const wanted = scenario.semantic?.[p.query] ?? [];
      const hits = wanted.flatMap((needle) => live(library.tabs).filter((t) => t.title.includes(needle)).map((t) => ({ tabId: t.id, spaceId: t.spaceId, score: 0.03 })));
      return reply({ hits, mode: 'hybrid' });
    }
    default: return send({ type: 'error', id: m.id, code: 'ERR_BAD_REQUEST', message: `the fake host does not answer ${m.type}` });
  }
}

let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0);
    if (buffer.length < 4 + length) break;
    const body = buffer.subarray(4, 4 + length);
    buffer = buffer.subarray(4 + length);
    try { handle(JSON.parse(body.toString('utf8'))); } catch { /* a frame the fake does not understand is ignored */ }
  }
});
process.stdin.on('end', () => process.exit(0));
send({ type: 'bridge.status', companion: 'connected' });
