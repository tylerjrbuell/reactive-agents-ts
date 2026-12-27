/**
 * in-memory-session-entry-store.ts — Behavioral mirror of SQLite
 * {@link makeSessionEntryStore} held in process memory for
 * {@link makeInMemoryRunStore}.
 *
 * @module
 */
import { Effect } from "effect";
import {
  extractSessionEntryChain,
  hasEmbeddedHistoryBlob,
  type SessionEntry,
  type SessionSnapshot,
} from "@reactive-agents/core";
import { cloneForkedChain, type SessionEntryStore } from "./session-entry-store.js";

/**
 * Create a fresh, isolated in-memory {@link SessionEntryStore}.
 */
export function makeInMemorySessionEntryStore(): SessionEntryStore {
  const byId = new Map<string, SessionEntry>();
  const bySession = new Map<string, SessionEntry[]>();
  const snapshots = new Map<string, SessionSnapshot>();

  const insertEntry = (entry: SessionEntry): void => {
    if (entry.kind === "compact_boundary" && hasEmbeddedHistoryBlob(entry)) {
      return;
    }
    const existing = byId.get(entry.entryId);
    if (existing !== undefined) {
      const prevBucket = bySession.get(existing.sessionId);
      if (prevBucket !== undefined) {
        const idx = prevBucket.findIndex((e) => e.entryId === entry.entryId);
        if (idx >= 0) prevBucket.splice(idx, 1);
      }
    }
    byId.set(entry.entryId, entry);
    let bucket = bySession.get(entry.sessionId);
    if (bucket === undefined) {
      bucket = [];
      bySession.set(entry.sessionId, bucket);
    }
    bucket.push(entry);
  };

  return {
    appendSessionEntry: (entry) =>
      Effect.sync(() => {
        insertEntry(entry);
      }),

    getSessionEntry: (entryId) => Effect.sync(() => byId.get(entryId)),

    listSessionEntries: (sessionId) =>
      Effect.sync(() => [...(bySession.get(sessionId) ?? [])]),

    getSessionChain: (sessionId, headEntryId) =>
      Effect.sync(() =>
        extractSessionEntryChain(bySession.get(sessionId) ?? [], headEntryId),
      ),

    forkSessionEntries: (sourceSessionId, targetSessionId, fromEntryId) =>
      Effect.sync(() => {
        const sourceChain = extractSessionEntryChain(
          bySession.get(sourceSessionId) ?? [],
          fromEntryId,
        );
        const cloned = cloneForkedChain(sourceChain, targetSessionId);
        for (const entry of cloned) {
          insertEntry(entry);
        }
        const sourceSnapshot = snapshots.get(sourceSessionId);
        if (sourceSnapshot !== undefined) {
          snapshots.set(targetSessionId, {
            ...sourceSnapshot,
            sessionId: targetSessionId,
          });
        }
        return cloned;
      }),

    saveSessionSnapshot: (snapshot) =>
      Effect.sync(() => {
        snapshots.set(snapshot.sessionId, snapshot);
      }),

    getLatestSessionSnapshot: (sessionId) =>
      Effect.sync(() => snapshots.get(sessionId)),

    deleteSessionEntries: (sessionId) =>
      Effect.sync(() => {
        const bucket = bySession.get(sessionId);
        const count = bucket?.length ?? 0;
        if (bucket !== undefined) {
          for (const entry of bucket) {
            byId.delete(entry.entryId);
          }
          bySession.delete(sessionId);
        }
        snapshots.delete(sessionId);
        return count;
      }),
  };
}
