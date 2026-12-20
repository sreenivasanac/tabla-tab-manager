import { BRIDGE_CHUNK_DATA_BYTES, BRIDGE_CHUNK_THRESHOLD_BYTES, BRIDGE_MAX_TRANSFER_BYTES, BRIDGE_TRANSFER_TIMEOUT_MS, type NativeBridgeMessage } from '@tabla/shared-schema';

// Splits one large bridge message into chunk frames and puts them back together on the way in.
// Byte-compatible with TablaCore/Chunker.swift: both are held to tests/fixtures/golden-bridge.json.

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  // In slices: String.fromCharCode cannot take a quarter of a million arguments at once.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array | null {
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch { return null; }
}

export const utf8 = (text: string) => encoder.encode(text);
/** True when a message of this many bytes must travel in chunks. */
export const needsChunking = (byteCount: number) => byteCount > BRIDGE_CHUNK_THRESHOLD_BYTES;

/** The frames that carry `bytes` (the UTF-8 JSON of one bridge message): begin, data…, commit. */
export async function chunkFrames(bytes: Uint8Array, messageType: string, transferId: string, chunkBytes = BRIDGE_CHUNK_DATA_BYTES): Promise<NativeBridgeMessage[]> {
  const totalChunks = Math.max(1, Math.ceil(bytes.length / chunkBytes));
  const frames: NativeBridgeMessage[] = [{ type: 'chunk.begin', transferId, messageType, totalBytes: bytes.length, totalChunks, sha256: await sha256Hex(bytes) }];
  for (let index = 0; index < totalChunks; index++) frames.push({ type: 'chunk.data', transferId, index, dataB64: toBase64(bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes)) });
  frames.push({ type: 'chunk.commit', transferId });
  return frames;
}

export type ChunkOutcome =
  | { kind: 'pending' }
  /** Verified: the text of the original message. */
  | { kind: 'complete'; transferId: string; messageType: string; text: string; sha256: string }
  | { kind: 'failed'; transferId: string; code: string; message: string };

interface Transfer { messageType: string; totalBytes: number; totalChunks: number; sha256: string; parts: Map<number, Uint8Array>; received: number; startedAt: number }

/**
 * Collects the chunks of incoming transfers. A transfer is handed over only after its length,
 * chunk count and SHA-256 all match what chunk.begin announced.
 */
export class ChunkAssembler {
  private transfers = new Map<string, Transfer>();

  get open(): number { return this.transfers.size; }

  /** Feeds one chunk frame. */
  async accept(frame: Extract<NativeBridgeMessage, { type: 'chunk.begin' | 'chunk.data' | 'chunk.commit' }>, now: number): Promise<ChunkOutcome> {
    const fail = (code: string, message: string): ChunkOutcome => { this.transfers.delete(frame.transferId); return { kind: 'failed', transferId: frame.transferId, code, message }; };
    if (frame.type === 'chunk.begin') {
      if (frame.totalBytes < 0 || frame.totalBytes > BRIDGE_MAX_TRANSFER_BYTES) return fail('ERR_FRAME_TOO_LARGE', `A transfer may be at most ${BRIDGE_MAX_TRANSFER_BYTES} bytes`);
      if (frame.totalChunks < 1 || frame.totalChunks > frame.totalBytes + 1) return fail('ERR_BAD_REQUEST', 'Bad chunk count');
      this.transfers.set(frame.transferId, { messageType: frame.messageType, totalBytes: frame.totalBytes, totalChunks: frame.totalChunks, sha256: frame.sha256, parts: new Map(), received: 0, startedAt: now });
      return { kind: 'pending' };
    }
    const t = this.transfers.get(frame.transferId);
    if (!t) return fail('ERR_UNKNOWN_TRANSFER', 'No transfer with this id is open');
    if (frame.type === 'chunk.data') {
      const data = fromBase64(frame.dataB64);
      if (!data || frame.index < 0 || frame.index >= t.totalChunks) return fail('ERR_BAD_REQUEST', 'Bad chunk');
      t.received += data.length - (t.parts.get(frame.index)?.length ?? 0);
      if (t.received > t.totalBytes) return fail('ERR_FRAME_TOO_LARGE', 'More bytes arrived than were announced');
      t.parts.set(frame.index, data);
      return { kind: 'pending' };
    }
    this.transfers.delete(frame.transferId);
    if (t.parts.size !== t.totalChunks) return fail('ERR_INCOMPLETE', `${t.totalChunks - t.parts.size} chunks are missing`);
    const joined = new Uint8Array(t.received);
    let offset = 0;
    for (let i = 0; i < t.totalChunks; i++) { const part = t.parts.get(i)!; joined.set(part, offset); offset += part.length; }
    if (joined.length !== t.totalBytes || (await sha256Hex(joined)) !== t.sha256) return fail('ERR_CHECKSUM', 'The transfer did not match its checksum');
    try { return { kind: 'complete', transferId: frame.transferId, messageType: t.messageType, text: decoder.decode(joined), sha256: t.sha256 }; } catch { return fail('ERR_BAD_REQUEST', 'The transfer is not text'); }
  }

  /** Drops transfers that began longer ago than the timeout and returns their ids. */
  expire(now: number, timeoutMs = BRIDGE_TRANSFER_TIMEOUT_MS): string[] {
    const stale = [...this.transfers].filter(([, t]) => now - t.startedAt > timeoutMs).map(([id]) => id);
    for (const id of stale) this.transfers.delete(id);
    return stale;
  }

  /** Forgets everything half-received: the other end went away. */
  reset(): void { this.transfers.clear(); }
}
