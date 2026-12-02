/**
 * tool-disclosure.ts — the public `.withTools({ disclosure, schemaBudget })`
 * settings and the ONE precedence rule for how a run's permitted tools are
 * presented.
 *
 * Disclosure and permission are separate axes (skills-and-extension-model
 * spec §12.2): the permitted set decides what MAY run; disclosure decides only
 * how that set is shown. Nothing here widens the permitted set.
 *
 * The public values map onto the internal modes (spec
 * 2026-12-01-tool-schema-allocator, "Public API (DX)"): `auto` → `auto` (the
 * tool schema allocator), `all` → `full`,
 * `discover` → `discover`, and the deprecated `index` → `auto`.
 * `schemaBudget` is the allocator's tools-array budget (harness
 * `toolSchemaBudget`); `all` ignores it.
 *
 * Precedence, highest first (spec §12.7 change 5):
 *   1. `.withTools({ disclosure })`
 *   2. the deprecated `.withHarness({ lazyDisclosure, toolDiscovery, toolIndex })`
 *      switches, then the `RA_LAZY_TOOLS` / `RA_TOOL_DISCOVERY` / `RA_TOOL_INDEX`
 *      env flags
 *   3. `contextProfile.toolDisclosureMode`
 *   4. the tier default, `CONTEXT_PROFILES[tier].toolDisclosureMode` (reasoning's
 *      `defaultToolDisclosureMode`): `auto` on local and mid, `discover` on
 *      large and frontier, where `auto` is opt-in (ablation gate OPT-IN,
 *      2026-12-01, ledger entry 04f171eb)
 * The winner, its source and the budget are recorded on
 * `run-started.config.disclosure`.
 */
import { DEFAULT_TOOL_SCHEMA_BUDGET, defaultToolDisclosureMode, fromDisclosureMode } from "@reactive-agents/reasoning";
import type { HarnessConfig, ResolvedHarness, ToolDisclosureMode } from "@reactive-agents/reasoning";
import type { ReactiveAgentsConfig } from "../types.js";

/**
 * Public disclosure setting for `.withTools({ disclosure })`. `"index"` is a
 * deprecated alias of `"auto"`, accepted so existing code keeps working.
 */
export type ToolDisclosure = "auto" | "all" | "discover" | "index";

/** Every valid {@link ToolDisclosure} value, for runtime validation of untyped callers. */
export const TOOL_DISCLOSURE_VALUES: readonly ToolDisclosure[] = ["auto", "all", "discover", "index"];

/** The values to suggest in messages and UIs (the deprecated alias left out). */
export const TOOL_DISCLOSURE_CHOICES: readonly ToolDisclosure[] = ["auto", "all", "discover"];

/** Type guard: `value` is a valid {@link ToolDisclosure}. */
export const isToolDisclosure = (value: unknown): value is ToolDisclosure =>
  typeof value === "string" && (TOOL_DISCLOSURE_VALUES as readonly string[]).includes(value);

/** The internal mode each public value maps onto. */
const INTERNAL_MODE: Readonly<Record<ToolDisclosure, ToolDisclosureMode>> = {
  auto: "auto",
  all: "full",
  discover: "discover",
  index: "auto",
};

/** The one-line notice for the deprecated `"index"` value. */
export const INDEX_ALIAS_NOTICE =
  `withTools({ disclosure: "index" }) is deprecated: it is an alias of "auto". ` +
  `Use "auto" (the default on local and mid tiers).`;

/**
 * A notice that prints at most once for the life of its noticer. `fired`
 * reports whether it has printed. Exported for the pin; the module keeps one
 * noticer, so the deprecation prints once per process.
 */
export interface OnceNotice {
  (value: ToolDisclosure): void;
  readonly fired: boolean;
}

/** Make a noticer that calls `emit` with {@link INDEX_ALIAS_NOTICE} the first time it sees `"index"`. */
export function makeIndexAliasNotice(emit: (message: string) => void): OnceNotice {
  let fired = false;
  const notice = (value: ToolDisclosure): void => {
    if (value !== "index" || fired) return;
    fired = true;
    emit(INDEX_ALIAS_NOTICE);
  };
  return Object.defineProperty(notice, "fired", { get: () => fired }) as OnceNotice;
}

/** The layer that decided a run's disclosure. */
export type DisclosureSource = "withTools" | "harness" | "env" | "profile" | "default";

/**
 * The resolved disclosure of a run. `mode` uses the public names (the
 * deprecated `"index"` reports as `"auto"`); `custom` is a switch combination a
 * caller built from the deprecated switches that matches no named mode.
 * `schemaBudget` is the tools-array budget in wire tokens per turn the
 * allocator uses (`.withTools({ schemaBudget })`, else
 * `contextProfile.toolSchemaBudget`, else 4,000); mode `"all"` ignores it.
 */
export interface ResolvedDisclosure {
  readonly mode: Exclude<ToolDisclosure, "index"> | "custom";
  readonly source: DisclosureSource;
  readonly schemaBudget: number;
}

const DISCLOSURE_SWITCHES = ["lazyDisclosure", "toolDiscovery", "toolIndex"] as const;
const DISCLOSURE_ENV_FLAGS = ["RA_LAZY_TOOLS", "RA_TOOL_DISCOVERY", "RA_TOOL_INDEX"] as const;

/**
 * The harness config a run resolves with: the caller's `.withHarness()` config,
 * with `.withTools({ disclosure })` expanded over its three disclosure switches
 * and `.withTools({ schemaBudget })` as `toolSchemaBudget`. Every switch is set
 * explicitly, so neither `.withHarness` nor an env flag can leak through. With
 * neither set, returns the caller's config object unchanged, so the envelope is
 * byte-identical to one built without these settings.
 */
export function disclosureHarness(config: ReactiveAgentsConfig): HarnessConfig | undefined {
  const harness = config.reasoningOptions?.harness;
  if (config.toolDisclosure === undefined && config.toolSchemaBudget === undefined) return harness;
  return {
    ...harness,
    ...(config.toolDisclosure !== undefined ? fromDisclosureMode(INTERNAL_MODE[config.toolDisclosure]) : {}),
    ...(config.toolSchemaBudget !== undefined ? { toolSchemaBudget: config.toolSchemaBudget } : {}),
  };
}

type DisclosureSwitches = Pick<ResolvedHarness, "lazyDisclosure" | "toolDiscovery" | "toolIndex" | "disclosureMode">;

/**
 * Name the resolved switch combination in public terms, by the kernel's own
 * rule (tool-surface.ts): pruning off is `all`; an explicit `discover` stays
 * strict; otherwise the tool index selects the allocator (`auto`).
 */
function modeOf(h: DisclosureSwitches): ResolvedDisclosure["mode"] {
  if (!h.lazyDisclosure) return "all";
  if (h.disclosureMode === "discover") return "discover";
  if (h.toolIndex) return "auto";
  if (h.toolDiscovery) return "discover";
  return "custom";
}

/**
 * Report which layer decided the run's disclosure, the mode it resolved to and
 * the tools-array budget. `resolved` is the harness the run actually resolved
 * (via {@link disclosureHarness}); `env` is the process environment it read.
 * Pure apart from its arguments.
 */
export function resolveDisclosure(
  config: ReactiveAgentsConfig,
  resolved: DisclosureSwitches & Pick<ResolvedHarness, "toolSchemaBudget">,
  env: NodeJS.ProcessEnv,
): ResolvedDisclosure {
  const schemaBudget =
    resolved.toolSchemaBudget ?? config.contextProfile?.toolSchemaBudget ?? DEFAULT_TOOL_SCHEMA_BUDGET;
  const at = (mode: ResolvedDisclosure["mode"], source: DisclosureSource): ResolvedDisclosure => ({
    mode,
    source,
    schemaBudget,
  });
  if (config.toolDisclosure !== undefined) {
    return at(config.toolDisclosure === "index" ? "auto" : config.toolDisclosure, "withTools");
  }
  const mode = modeOf(resolved);
  const harness = config.reasoningOptions?.harness;
  if (DISCLOSURE_SWITCHES.some((k) => harness?.[k] !== undefined)) return at(mode, "harness");
  if (DISCLOSURE_ENV_FLAGS.some((k) => (env[k] ?? "") !== "")) return at(mode, "env");
  // A profile naming its own tier's default reports "default": the builder's
  // auto-resolved profile carries the tier table's value (resolveProfileWithWindow).
  const named = config.contextProfile?.toolDisclosureMode;
  const tierDefault = defaultToolDisclosureMode({ tier: config.contextProfile?.tier }, config.provider);
  if (named !== undefined && (named === "index" ? "auto" : named) !== tierDefault) return at(mode, "profile");
  return at(mode, "default");
}
