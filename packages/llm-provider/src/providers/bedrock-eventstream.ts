// AWS binary eventstream decoder (application/vnd.amazon.eventstream), the
// framing Bedrock uses for `invoke-with-response-stream`. It is NOT SSE.
//
// Frame layout (big-endian):
//   total length (4) | headers length (4) | prelude CRC32 (4)
//   headers (headers length bytes) | payload | message CRC32 (4)
// The prelude CRC covers the first 8 bytes; the message CRC covers everything
// before it.

/** One decoded eventstream frame. */
export interface EventStreamFrame {
  /** String headers only (`:message-type`, `:event-type`, `:exception-type`, ...). */
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: Uint8Array;
}

/** Result of feeding one chunk: completed frames, plus `error` once the stream is corrupt. */
export interface EventStreamPush {
  readonly frames: EventStreamFrame[];
  /** Set when framing or a checksum failed; the decoder yields nothing more afterwards. */
  readonly error?: string;
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE) of `bytes[start, end)`. */
export const crc32 = (bytes: Uint8Array, start = 0, end = bytes.length): number => {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** Fixed value sizes of the non-string header types (type id -> bytes). */
const FIXED_HEADER_SIZE: Readonly<Record<number, number>> = {
  0: 0, // true
  1: 0, // false
  2: 1, // byte
  3: 2, // short
  4: 4, // int
  5: 8, // long
  8: 8, // timestamp
  9: 16, // uuid
};

/** Decode the header block; a string means the block is malformed. */
const decodeHeaders = (view: DataView, bytes: Uint8Array, start: number, end: number): Record<string, string> | string => {
  const headers: Record<string, string> = {};
  const text = new TextDecoder();
  let p = start;
  while (p < end) {
    const nameLen = bytes[p]!;
    const name = text.decode(bytes.subarray(p + 1, p + 1 + nameLen));
    p += 1 + nameLen;
    const type = bytes[p]!;
    p += 1;
    if (type === 6 || type === 7) {
      const len = view.getUint16(p);
      if (type === 7) headers[name] = text.decode(bytes.subarray(p + 2, p + 2 + len));
      p += 2 + len;
    } else {
      const size = FIXED_HEADER_SIZE[type];
      if (size === undefined) return `unknown eventstream header type ${type}`;
      p += size;
    }
    if (p > end) return "eventstream header overruns its block";
  }
  return headers;
};

/**
 * Incremental decoder: feed it network chunks of any size (frames may be split
 * at any byte, including inside the 12-byte prelude); each `push` returns the
 * frames that chunk completed. Both CRCs are verified; a corrupt stream sets
 * `error` on the result and the decoder yields nothing afterwards.
 *
 * @returns an object whose `push` consumes a chunk
 */
export const makeEventStreamDecoder = (): { readonly push: (chunk: Uint8Array) => EventStreamPush } => {
  let buffer = new Uint8Array(0);
  let failed: string | undefined;
  return {
    push: (chunk) => {
      if (failed !== undefined) return { frames: [], error: failed };
      const merged = new Uint8Array(buffer.length + chunk.length);
      merged.set(buffer, 0);
      merged.set(chunk, buffer.length);
      buffer = merged;
      const frames: EventStreamFrame[] = [];
      const fail = (error: string): EventStreamPush => {
        failed = error;
        return { frames, error };
      };
      for (;;) {
        if (buffer.length < 12) break;
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const total = view.getUint32(0);
        const headersLen = view.getUint32(4);
        if (crc32(buffer, 0, 8) !== view.getUint32(8)) return fail("eventstream prelude checksum mismatch");
        if (total < 16 + headersLen) return fail("eventstream frame length is inconsistent");
        if (buffer.length < total) break;
        if (crc32(buffer, 0, total - 4) !== view.getUint32(total - 4)) {
          return fail("eventstream message checksum mismatch");
        }
        const headers = decodeHeaders(view, buffer, 12, 12 + headersLen);
        if (typeof headers === "string") return fail(headers);
        frames.push({ headers, payload: buffer.slice(12 + headersLen, total - 4) });
        buffer = buffer.slice(total);
      }
      return { frames };
    },
  };
};

/**
 * Encode one frame with string headers. Used by tests to build fixtures; kept
 * beside the decoder so the two cannot drift.
 */
export const encodeEventStreamFrame = (headers: Readonly<Record<string, string>>, payload: Uint8Array): Uint8Array => {
  const text = new TextEncoder();
  const parts: number[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const n = text.encode(name);
    const v = text.encode(value);
    parts.push(n.length, ...n, 7, (v.length >> 8) & 0xff, v.length & 0xff, ...v);
  }
  const headerBytes = Uint8Array.from(parts);
  const total = 16 + headerBytes.length + payload.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out, 0, 8));
  out.set(headerBytes, 12);
  out.set(payload, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out, 0, total - 4));
  return out;
};
