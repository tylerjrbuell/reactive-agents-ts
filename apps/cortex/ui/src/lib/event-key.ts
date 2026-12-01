// apps/cortex/ui/src/lib/event-key.ts
/**
 * Dedupe key for a live-bus message: the persisted-event replay and the live socket can
 * deliver the same event twice. The key used to be the whole payload JSON, so the run
 * store held a second copy of every event for the life of the run. This keeps `ts|type`
 * plus length and two independent 32-bit hashes of the payload: a fixed ~40 bytes per
 * event, with a collision needing a same-ts, same-type, same-length double-hash match.
 */
export function eventDedupeKey(msg: { readonly ts: number; readonly type: string; readonly payload: unknown }): string {
  const s = JSON.stringify(msg.payload) ?? "";
  let a = 0x811c9dc5; // FNV-1a
  let b = 5381; // djb2
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = (Math.imul(b, 33) + c) | 0;
  }
  return `${msg.ts}|${msg.type}|${s.length}|${(a >>> 0).toString(36)}|${(b >>> 0).toString(36)}`;
}
