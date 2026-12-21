/**
 * Generic zero-token REST/GraphQL `HttpDeltaPoller` transport engine.
 *
 * Persists ETag, cursor, and bounded seen-item watermarks in SQLite
 * (`cortex_trigger_cursors`) so restarts never re-fire seen items and
 * `304 Not Modified` / unchanged cursor checks consume 0 LLM tokens.
 */
import { Effect } from "effect";
import type { AutonomicsDb } from "../autonomics.js";
import { resolveDotPath, type TriggerRecord } from "../triggers-eval.js";
import {
  makeDefaultSecretResolver,
  mintStimulusId,
  renderSimpleTemplate,
  scrubStimulusOutput,
  type DeltaPollConfig,
  type FetchFn,
  type SecretResolver,
  type Stimulus,
} from "./types.js";

export interface TriggerCursorState {
  readonly triggerId: string;
  readonly etag: string | null;
  readonly cursor: string | null;
  readonly lastItemId: string | null;
  readonly seenFingerprints: readonly string[];
  readonly lastPolledAt: number | null;
  readonly lastStatus: number | null;
}

interface CursorRow {
  readonly trigger_id: string;
  readonly etag: string | null;
  readonly cursor: string | null;
  readonly last_item_id: string | null;
  readonly seen_ids_json: string;
  readonly last_polled_at: number | null;
  readonly last_status: number | null;
}

export interface DeltaPollResult {
  readonly ok: boolean;
  readonly status: number;
  readonly notModified: boolean;
  readonly stimuli: readonly Stimulus[];
  readonly cursor: string | null;
  readonly etag: string | null;
  readonly tokensUsed: 0;
  readonly error?: string;
}

export interface HttpDeltaPollerOptions {
  readonly fetchFn?: FetchFn | undefined;
  readonly secretResolver?: SecretResolver | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly onStimulus?: ((stimulus: Stimulus) => void) | undefined;
}

const MAX_SEEN_FINGERPRINTS = 250;

function parseSeenList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Read persisted cursor state for a trigger from SQLite. */
export function readTriggerCursor(db: AutonomicsDb, triggerId: string): TriggerCursorState | null {
  const row = db
    .prepare("SELECT * FROM cortex_trigger_cursors WHERE trigger_id = ?")
    .get(triggerId) as CursorRow | null;
  if (!row) return null;
  return {
    triggerId: row.trigger_id,
    etag: row.etag,
    cursor: row.cursor,
    lastItemId: row.last_item_id,
    seenFingerprints: parseSeenList(row.seen_ids_json),
    lastPolledAt: row.last_polled_at,
    lastStatus: row.last_status,
  };
}

/** Persist updated cursor state for a trigger in SQLite (restart-safe). */
export function writeTriggerCursor(db: AutonomicsDb, state: TriggerCursorState, now = Date.now()): void {
  const bounded = state.seenFingerprints.slice(-MAX_SEEN_FINGERPRINTS);
  db.prepare(
    `INSERT INTO cortex_trigger_cursors
     (trigger_id, etag, cursor, last_item_id, seen_ids_json, last_polled_at, last_status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(trigger_id) DO UPDATE SET
       etag = excluded.etag,
       cursor = excluded.cursor,
       last_item_id = excluded.last_item_id,
       seen_ids_json = excluded.seen_ids_json,
       last_polled_at = excluded.last_polled_at,
       last_status = excluded.last_status,
       updated_at = excluded.updated_at`,
  ).run(
    state.triggerId,
    state.etag,
    state.cursor,
    state.lastItemId,
    JSON.stringify(bounded),
    state.lastPolledAt ?? now,
    state.lastStatus,
    now,
  );
}

function asItemRecords(body: unknown, itemsPath: string | undefined): readonly Record<string, unknown>[] {
  const target = itemsPath && itemsPath.trim().length > 0 ? resolveDotPath(body, itemsPath) : body;
  if (!Array.isArray(target)) return [];
  return target.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
}

function stringifyField(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") return val.trim() || undefined;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return undefined;
}

/** Generic connector-agnostic HTTP/GraphQL delta poller backed by SQLite cursors. */
export class HttpDeltaPoller {
  private readonly fetchFn: FetchFn;
  private readonly secretResolver: SecretResolver;
  private readonly onStimulus: ((stimulus: Stimulus) => void) | undefined;

  constructor(private readonly db: AutonomicsDb, opts: HttpDeltaPollerOptions = {}) {
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.secretResolver = opts.secretResolver ?? makeDefaultSecretResolver(opts.env);
    this.onStimulus = opts.onStimulus;
  }

  /** Execute one zero-token poll cycle for a `delta_poll` trigger. */
  pollOnce(trigger: TriggerRecord): Effect.Effect<DeltaPollResult, never> {
    return Effect.promise(async (): Promise<DeltaPollResult> => {
      const cfg: DeltaPollConfig | undefined = trigger.config.deltaPoll;
      if (!cfg || !cfg.url.trim()) {
        return {
          ok: false,
          status: 400,
          notModified: false,
          stimuli: [],
          cursor: null,
          etag: null,
          tokensUsed: 0,
          error: "Trigger is missing deltaPoll.url configuration.",
        };
      }

      const prev = readTriggerCursor(this.db, trigger.id);
      const headers = new Headers();
      if (cfg.headers) {
        for (const [k, v] of Object.entries(cfg.headers)) {
          headers.set(k, v);
        }
      }
      if (cfg.authSecretRef) {
        const secret = this.secretResolver(cfg.authSecretRef);
        if (secret) {
          const headerName = cfg.authHeaderName?.trim() || "Authorization";
          const scheme = cfg.authScheme !== undefined ? cfg.authScheme.trim() : "Bearer";
          headers.set(headerName, scheme ? `${scheme} ${secret}` : secret);
        }
      }
      const etagHeader = cfg.etagHeader?.trim();
      if (etagHeader && prev?.etag) {
        headers.set(etagHeader, prev.etag);
      }

      const templateVars: Record<string, unknown> = {
        cursor: prev?.cursor ?? "",
        lastItemId: prev?.lastItemId ?? "",
      };
      const url = renderSimpleTemplate(cfg.url.trim(), templateVars);
      const method = cfg.method ?? "GET";
      const body =
        method === "POST" && cfg.bodyJson
          ? renderSimpleTemplate(cfg.bodyJson, templateVars)
          : undefined;
      if (body && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }

      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
        });
      } catch (err) {
        return {
          ok: false,
          status: 0,
          notModified: false,
          stimuli: [],
          cursor: prev?.cursor ?? null,
          etag: prev?.etag ?? null,
          tokensUsed: 0,
          error: scrubStimulusOutput(String(err)),
        };
      }

      const now = Date.now();
      const nextEtag = res.headers.get("etag") ?? prev?.etag ?? null;

      if (res.status === 304) {
        writeTriggerCursor(
          this.db,
          {
            triggerId: trigger.id,
            etag: nextEtag,
            cursor: prev?.cursor ?? null,
            lastItemId: prev?.lastItemId ?? null,
            seenFingerprints: prev?.seenFingerprints ?? [],
            lastPolledAt: now,
            lastStatus: 304,
          },
          now,
        );
        return {
          ok: true,
          status: 304,
          notModified: true,
          stimuli: [],
          cursor: prev?.cursor ?? null,
          etag: nextEtag,
          tokensUsed: 0,
        };
      }

      if (!res.ok) {
        writeTriggerCursor(
          this.db,
          {
            triggerId: trigger.id,
            etag: prev?.etag ?? null,
            cursor: prev?.cursor ?? null,
            lastItemId: prev?.lastItemId ?? null,
            seenFingerprints: prev?.seenFingerprints ?? [],
            lastPolledAt: now,
            lastStatus: res.status,
          },
          now,
        );
        return {
          ok: false,
          status: res.status,
          notModified: false,
          stimuli: [],
          cursor: prev?.cursor ?? null,
          etag: prev?.etag ?? null,
          tokensUsed: 0,
          error: `Upstream returned HTTP ${res.status}`,
        };
      }

      let json: unknown;
      try {
        json = await res.json();
      } catch (err) {
        return {
          ok: false,
          status: res.status,
          notModified: false,
          stimuli: [],
          cursor: prev?.cursor ?? null,
          etag: nextEtag,
          tokensUsed: 0,
          error: `Invalid JSON response: ${scrubStimulusOutput(String(err))}`,
        };
      }

      const items = asItemRecords(json, cfg.itemsPath);
      const seenSet = new Set(prev?.seenFingerprints ?? []);
      const nextSeen = [...(prev?.seenFingerprints ?? [])];
      const stimuli: Stimulus[] = [];
      let nextCursor = prev?.cursor ?? null;
      let nextLastItemId = prev?.lastItemId ?? null;

      // Top-level cursor path (if present outside individual items)
      if (cfg.cursorPath) {
        const topCursor = stringifyField(resolveDotPath(json, cfg.cursorPath));
        if (topCursor && (!nextCursor || topCursor > nextCursor)) {
          nextCursor = topCursor;
        }
      }

      const eventName = cfg.eventName?.trim() || "delta_poll.item";
      const itemIdPath = cfg.itemIdPath?.trim() || "id";
      const updatedAtPath = cfg.updatedAtPath?.trim();

      for (const item of items) {
        const itemId = stringifyField(resolveDotPath(item, itemIdPath));
        const updatedAt = updatedAtPath ? stringifyField(resolveDotPath(item, updatedAtPath)) : undefined;
        const fp = `${itemId ?? JSON.stringify(item).slice(0, 80)}::${updatedAt ?? ""}`;

        if (seenSet.has(fp)) continue;
        // Also skip if cursorPath matches updatedAtPath and item is older/equal to persisted cursor
        if (updatedAt && prev?.cursor && cfg.cursorPath === updatedAtPath && updatedAt <= prev.cursor) {
          continue;
        }

        seenSet.add(fp);
        nextSeen.push(fp);
        if (itemId) nextLastItemId = itemId;
        if (updatedAt && (!nextCursor || updatedAt > nextCursor)) {
          nextCursor = updatedAt;
        }
        if (cfg.cursorPath && cfg.cursorPath !== updatedAtPath) {
          const itemCursor = stringifyField(resolveDotPath(item, cfg.cursorPath));
          if (itemCursor && (!nextCursor || itemCursor > nextCursor)) {
            nextCursor = itemCursor;
          }
        }

        const stimulus: Stimulus = {
          id: mintStimulusId("poll"),
          triggerId: trigger.id,
          autonomicId: trigger.autonomicId,
          transport: "delta_poll",
          eventName,
          ...(itemId ? { itemId } : {}),
          payload: scrubStimulusOutput(item),
          receivedAt: now,
          tokensUsed: 0,
        };
        stimuli.push(stimulus);
        this.onStimulus?.(stimulus);
      }

      writeTriggerCursor(
        this.db,
        {
          triggerId: trigger.id,
          etag: nextEtag,
          cursor: nextCursor,
          lastItemId: nextLastItemId,
          seenFingerprints: nextSeen,
          lastPolledAt: now,
          lastStatus: res.status,
        },
        now,
      );

      return {
        ok: true,
        status: res.status,
        notModified: false,
        stimuli,
        cursor: nextCursor,
        etag: nextEtag,
        tokensUsed: 0,
      };
    });
  }
}
