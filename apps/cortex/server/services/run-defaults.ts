/**
 * The one place Cortex decides which provider, model and tool posture a new run or chat starts
 * with when the request does not say. Every entry path calls it: `POST /api/chat/sessions`
 * (and the chat service's posture default), `POST /api/runs` (Beacon bar and Lab), the
 * `runs.start` op, and Autonomic create.
 *
 * Layering, highest first: explicit request fields > the saved agent's own config (applied by the
 * caller before it reaches here) > saved Settings preferences > the built-in fallback
 * (`DEFAULT_CORTEX_PREFERENCES`). Approval needs no field of its own: the posture picks the gate
 * (`deskGateParams`, `buildToolPosturePolicy`) and `effectiveApprovalPolicy` supplies the ask-first default.
 */
import { Effect } from "effect";
import type { CortexDb } from "../db/toolset-queries.js";
import { getPreferences, type CortexPreferences } from "./preferences.js";
import { parseToolPosture, type ToolPosture } from "./tool-posture.js";

/** The fields a request may already have set. */
export interface RunDefaultsRequest {
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly toolPosture?: unknown;
}

/** The provider, model and posture a run starts with. `model` is absent when none is saved for that provider. */
export interface ResolvedRunDefaults {
  readonly provider: string;
  readonly model?: string;
  readonly toolPosture: ToolPosture;
}

/** The saved Settings fields the resolver reads. */
export type RunDefaultsPreferences = Pick<CortexPreferences, "defaultProvider" | "defaultModel" | "defaultToolPosture">;

const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.trim() !== "" ? v.trim() : undefined);

/**
 * Resolve the defaults for one start. Pure. A saved model belongs to the saved provider, so it is
 * used only when the resolved provider is that provider (an explicit other provider gets the
 * framework's model default instead of a mismatched id).
 */
export function resolveRunDefaults(prefs: RunDefaultsPreferences, request: RunDefaultsRequest = {}): ResolvedRunDefaults {
  const provider = nonEmpty(request.provider) ?? prefs.defaultProvider;
  const model = nonEmpty(request.model) ?? (provider === prefs.defaultProvider ? nonEmpty(prefs.defaultModel) : undefined);
  const toolPosture = parseToolPosture(request.toolPosture) ?? prefs.defaultToolPosture;
  return { provider, ...(model !== undefined ? { model } : {}), toolPosture };
}

/**
 * A desk-run launch with the saved defaults filled in for what the request left unset (provider,
 * model, tool posture). A field the request set is never replaced.
 */
export function withRunDefaults<L extends { readonly provider?: string; readonly model?: string; readonly toolPosture?: ToolPosture }>(
  launch: L,
  resolve: (request: RunDefaultsRequest) => ResolvedRunDefaults,
): L {
  const d = resolve({ provider: launch.provider, model: launch.model, toolPosture: launch.toolPosture });
  return { ...launch, provider: d.provider, ...(d.model !== undefined ? { model: d.model } : {}), toolPosture: d.toolPosture };
}

/** The saved defaults, read now from the preferences table (a start reads them fresh, so a Settings save applies at once). */
export function savedRunDefaults(db: CortexDb, request: RunDefaultsRequest = {}): ResolvedRunDefaults {
  return resolveRunDefaults(Effect.runSync(getPreferences(db)), request);
}
