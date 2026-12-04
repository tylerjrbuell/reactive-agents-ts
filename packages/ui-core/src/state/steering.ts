/**
 * Steering a live run from any UI binding. A steering message is user input queued onto a running
 * run and applied by the kernel at the next iteration boundary (runtime `RunHandle.steer` /
 * `agent.steer`). A binding follows the run over an SSE stream and holds no handle, so the
 * handle's verb reaches it through one of two seams, both optional:
 *
 * - `steer`: an adapter the host supplies. In-process hosts pass `handle.steer`; a server route
 *   wrapper passes its own call. It returns the framework's receipt.
 * - `steerUrl`: an endpoint the host serves. The binding POSTs `{ text, runId }` and reads a
 *   {@link SteeringReceipt} back as JSON. The framework ships no such route: the host owns it.
 *
 * With neither, `steer` answers `{ accepted: false, reason: "no-live-run" }`. Pure of any
 * framework: the bindings only call {@link createSteer} and expose the result.
 */
import type { FetchLike } from "../stream/connect.js";

/**
 * Why a steer was not accepted: the runtime's `SteeringRejection` reasons, plus `unreachable`, which only
 * a `steerUrl` call produces (a network error, a 5xx, or a reply that is not JSON). `unreachable` says the
 * server was not heard from, so the run may well be live; `no-live-run` says it answered that none is.
 */
export type SteeringRejection = "queue-full" | "too-long" | "empty" | "no-live-run" | "unreachable";

/** What `steer` returns (mirrors runtime `SteeringReceipt`): the queued message's id, or why it was refused. */
export type SteeringReceipt =
  | { readonly accepted: true; readonly id: string }
  | { readonly accepted: false; readonly reason: SteeringRejection };

/** A host-supplied steer verb: an in-process `RunHandle.steer`, or a wrapper around the host's own call. */
export type SteerAdapter = (text: string) => SteeringReceipt | Promise<SteeringReceipt>;

/** Options a binding accepts to enable steering. */
export interface SteerOptions {
  /** Adapter that queues the message; wins over `steerUrl`. */
  readonly steer?: SteerAdapter | undefined;
  /** Endpoint that takes `POST { text, runId }` and answers a {@link SteeringReceipt} as JSON. */
  readonly steerUrl?: string | undefined;
  /** Transport for `steerUrl`; the global `fetch` by default. */
  readonly fetchImpl?: FetchLike | undefined;
}

/** Reasons a server can answer with (`unreachable` is the client's own, never read off the wire). */
const REJECTIONS: ReadonlySet<string> = new Set(["queue-full", "too-long", "empty", "no-live-run"]);

const NO_LIVE_RUN: SteeringReceipt = { accepted: false, reason: "no-live-run" };
const UNREACHABLE: SteeringReceipt = { accepted: false, reason: "unreachable" };

/** Read a receipt from untrusted JSON; anything malformed is `no-live-run`. */
export function parseSteeringReceipt(value: unknown): SteeringReceipt {
  if (typeof value !== "object" || value === null) return NO_LIVE_RUN;
  const v = value as { accepted?: unknown; id?: unknown; reason?: unknown };
  if (v.accepted === true && typeof v.id === "string" && v.id !== "") return { accepted: true, id: v.id };
  if (v.accepted === false && typeof v.reason === "string" && REJECTIONS.has(v.reason)) {
    return { accepted: false, reason: v.reason as SteeringRejection };
  }
  return NO_LIVE_RUN;
}

/**
 * Build the `steer(text)` action of a binding. `getRunId` reads the run being followed (sent to
 * `steerUrl`). The returned function never rejects: a network error, a 5xx or a reply that is not
 * JSON is `unreachable`; a JSON reply is read as a receipt (an unrecognised one is `no-live-run`).
 */
export function createSteer(options: SteerOptions, getRunId: () => string | undefined = () => undefined): (text: string) => Promise<SteeringReceipt> {
  return async (text: string): Promise<SteeringReceipt> => {
    try {
      if (options.steer) return await options.steer(text);
      if (options.steerUrl === undefined) return NO_LIVE_RUN;
      const doFetch: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
      const res = await doFetch(options.steerUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, runId: getRunId() }),
      });
      if (res.status >= 500) return UNREACHABLE;
      const body: unknown = await res.json().catch(() => undefined);
      return body === undefined ? UNREACHABLE : parseSteeringReceipt(body);
    } catch {
      return UNREACHABLE;
    }
  };
}
