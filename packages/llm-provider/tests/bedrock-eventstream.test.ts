import { describe, it, expect } from "bun:test";
import {
  crc32,
  encodeEventStreamFrame,
  makeEventStreamDecoder,
} from "../src/providers/bedrock-eventstream.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const chunkFrame = (json: unknown): Uint8Array =>
  encodeEventStreamFrame(
    { ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" },
    enc.encode(JSON.stringify({ bytes: Buffer.from(JSON.stringify(json)).toString("base64") })),
  );

describe("eventstream decoder", () => {
  it("crc32 matches the standard check value", () => {
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
  });

  it("decodes headers and payload of a whole frame", () => {
    const frame = chunkFrame({ type: "message_stop" });
    const { frames, error } = makeEventStreamDecoder().push(frame);
    expect(error).toBeUndefined();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.headers[":event-type"]).toBe("chunk");
    const wrapped = JSON.parse(dec.decode(frames[0]!.payload)) as { bytes: string };
    expect(JSON.parse(Buffer.from(wrapped.bytes, "base64").toString())).toEqual({ type: "message_stop" });
  });

  it("decodes several frames delivered in one chunk", () => {
    const a = chunkFrame({ n: 1 });
    const b = chunkFrame({ n: 2 });
    const both = new Uint8Array(a.length + b.length);
    both.set(a, 0);
    both.set(b, a.length);
    expect(makeEventStreamDecoder().push(both).frames).toHaveLength(2);
  });

  it("reassembles frames split at EVERY byte offset (incl. mid-prelude)", () => {
    const a = chunkFrame({ n: 1, text: "héllo" });
    const b = chunkFrame({ n: 2 });
    const all = new Uint8Array(a.length + b.length);
    all.set(a, 0);
    all.set(b, a.length);
    for (let cut = 1; cut < all.length; cut++) {
      const decoder = makeEventStreamDecoder();
      const first = decoder.push(all.subarray(0, cut));
      const second = decoder.push(all.subarray(cut));
      expect(first.error ?? second.error).toBeUndefined();
      expect([...first.frames, ...second.frames]).toHaveLength(2);
    }
  });

  it("decodes byte-at-a-time delivery", () => {
    const frame = chunkFrame({ n: 1 });
    const decoder = makeEventStreamDecoder();
    const out = [...frame].flatMap((byte) => decoder.push(Uint8Array.of(byte)).frames);
    expect(out).toHaveLength(1);
  });

  it("rejects a corrupted payload byte (message CRC)", () => {
    const frame = chunkFrame({ n: 1 }).slice();
    frame[frame.length - 6] = frame[frame.length - 6]! ^ 0xff;
    expect(makeEventStreamDecoder().push(frame).error).toContain("message checksum");
  });

  it("rejects a corrupted prelude (prelude CRC)", () => {
    const frame = chunkFrame({ n: 1 }).slice();
    frame[5] = frame[5]! ^ 0x01;
    expect(makeEventStreamDecoder().push(frame).error).toContain("prelude checksum");
  });

  it("stays failed after an error", () => {
    const decoder = makeEventStreamDecoder();
    const bad = chunkFrame({ n: 1 }).slice();
    bad[5] = bad[5]! ^ 0x01;
    decoder.push(bad);
    expect(decoder.push(chunkFrame({ n: 2 })).frames).toHaveLength(0);
  });

  it("surfaces exception frames with their headers", () => {
    const frame = encodeEventStreamFrame(
      { ":message-type": "exception", ":exception-type": "throttlingException" },
      enc.encode(JSON.stringify({ message: "Too many requests" })),
    );
    const { frames } = makeEventStreamDecoder().push(frame);
    expect(frames[0]!.headers[":exception-type"]).toBe("throttlingException");
  });
});
