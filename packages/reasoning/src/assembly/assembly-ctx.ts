import type { EventLog } from "./event-log.js";
import type { ResultStore } from "./result-store.js";
import type { ResolvedCapability } from "./capability.js";
import type { ProviderRequest } from "./types.js";
import type { AssemblyTrace } from "./trace.js";
import type { StandingFrameSection } from "./standing-frame.js";
import type { RunContract } from "../kernel/contract/run-contract.js";
import type { RunLedger } from "../kernel/ledger/run-ledger.js";
import type { SkillsContext } from "../kernel/state/kernel-state.js";
import type { RunAssessment } from "../kernel/assessment/assess.js";
import type { ResolvedHarness } from "../harness-config.js";
import type { AvailableLazyServer } from "@reactive-agents/tools";

export interface AssemblyInput {
  readonly log: EventLog;
  readonly capability: ResolvedCapability;
  /**
   * Resolved harness config for this pass (`KernelInput.harness`, Task 3).
   * Absent ⇒ stage call sites fall back to `resolveHarnessConfig()`
   * (env/default resolution), byte-identical to pre-Task-3 behavior.
   */
  readonly harness?: ResolvedHarness;
  readonly store: ResultStore;
  readonly persona: { system: string; environmentContext?: Readonly<Record<string, string>> };
  /**
   * H1 (2026-07-08 sweep, audit 03-F1): carried context from BEFORE this
   * kernel pass — strategy-switch handoffs, ToT selected-approach summaries,
   * reflexion param hints, memory bootstrap. Composed by every strategy but
   * WRITE-ONLY since the APC deletion removed its only renderer; the model
   * restarted blind after every switch. `volatileTailStage` now renders it —
   * it moved out of systemPromptStage in F10 because it changes per pass and
   * so cannot live inside the cached system prefix.
   */
  readonly priorContext?: string;
  /**
   * The text the system prompt's `Goal:` line renders instead of the goal event,
   * set only when a chat run's task inlines the conversation history and the
   * producer typed the current turn (`KernelInput.currentTurnText`, contained in
   * the task). The history stays once, in the first user message; the goal event
   * and everything else read the full goal. Absent: `Goal:` renders the goal.
   */
  readonly systemGoal?: string;
  /**
   * D1 (Projector): the upstream meta-loop DAG nodes the projector RENDERS from.
   * All optional — absent → byte-identical pre-D1 behavior. The projector reads
   * them (never mutates): `ledger` supplies handoff entries (audit 03-F5) +
   * requirement-satisfaction for the outstanding frame; `contract` supplies the
   * outstanding requirements (standing goal frame); `assessment` selects the
   * phase render profile; `longHorizon` is the opt-in gate for the outstanding
   * frame + phase profiles (default profile stays byte-identical).
   */
  readonly contract?: RunContract;
  readonly ledger?: RunLedger;
  readonly assessment?: RunAssessment;
  readonly longHorizon?: boolean;
  /** Current kernel iteration (0-indexed); Turn 0 suppresses standing-frame `msg[0]` mutation. */
  readonly iteration?: number;
  /** Remaining iterations in the run/pass budget (including the current one); drives reactive wrap-up cue when <= 2. */
  readonly remainingIterations?: number;
  /**
   * This call ships with zero tool schemas (think.ts `shouldWithholdTools`).
   * volatileTailStage then renders outstanding requirements as facts, never as
   * call directives. Absent ⇒ byte-identical to before.
   */
  readonly toolsWithheld?: boolean;
  /**
   * This iteration's resource meter line (harness switch `resourceMeter`,
   * already hooked and capped by the kernel: reason/resource-meter-turn.ts).
   * volatileTailStage appends it as the last line of the harness-status tail.
   * Absent ⇒ byte-identical to before.
   */
  readonly resourceMeter?: string;
  /**
   * Every tool call so far was the harness's own (input prefetch), so the thread
   * ends on a tool result with no model turn yet. volatileTailStage then carries
   * the harness-status tail in a user turn that restates the task first, so the
   * tail never stands alone as the model's only visible user turn. Absent ⇒
   * byte-identical to before.
   */
  readonly restateTask?: boolean;
  /**
   * True when the run is suspended awaiting human tool approval (GH #327).
   * `compactHistoryStage` defers compaction until the approval resolves so
   * pending tool-call IDs and rationale are never summarized away mid-gate.
   */
  readonly pendingApproval?: boolean;
  /**
   * Where `observationMasking.spillover` writes aged tool results
   * (`<baseDir>/.rax/runs/<runId>/obs/<seq>.txt`). Filled by think.ts only when
   * the harness spillover is enabled and a run id exists; absent ⇒ the stage
   * renders a preview with no path claim.
   */
  readonly spillover?: { readonly runId: string; readonly baseDir: string };
  /**
   * Pre-rendered skill XML. Skills are procedural instructions (SKILL.md
   * files), distinct from tools (callable functions). Rendered by
   * systemPromptStage in a labeled section separate from the tool reference.
   */
  readonly skillsContext?: SkillsContext;
  /**
   * Fraction in `[0.25, 1.0]` of the available input budget at which
   * `compactHistoryStage` triggers compaction. Default / absent → `1.0`
   * (byte-identical full-budget threshold).
   */
  readonly compactionTriggerRatio?: number;
  readonly tools: {
    schemas: readonly unknown[];
    /** Tools the dispatcher requires — drives the tier-adaptive in-prompt
     *  "Required tools (call these)" grouping for weak-FC local models. */
    requiredTools?: readonly string[];
    /** Schema verbosity for the in-prompt tool reference (from profile). */
    detail?: "names-only" | "names-and-types" | "full";
    /**
     * Wire tokens of the tools array this request ships, as the tool schema
     * allocator spent them (`ToolSchemaAllocation.spent`). Compaction reserves
     * this; absent ⇒ no tools array is billed (a request with no allocator).
     */
    schemaTokens?: number;
    /** Unloaded lazy MCP servers for Turn-0 Pre-Act Orientation (absent = none). */
    lazyServers?: readonly AvailableLazyServer[];
    /** True when additional tools exist beyond the visible surface (deferred / indexed). */
    hasDeferredTools?: boolean;
    /** Run-level tool schemas carried when `toolsWithheld` empties `schemas` so `systemPromptStage` preserves the cached system prefix. */
    withheldFromSchemas?: readonly unknown[];
  };
}

export interface AssemblyCtx extends AssemblyInput {
  systemPrompt: string;
  messages: ProviderRequest["messages"];
  toolSchemas: readonly unknown[];
  trace: AssemblyTrace;
  /** Standing-frame sections rendered by volatileTailStage (D1; moved there
   *  from systemPromptStage by F10). finalizeStage reads these to build the
   *  `projection` trace (section provenance). */
  standingSections?: readonly StandingFrameSection[];
}

export interface Projection {
  readonly request: ProviderRequest;
  readonly trace: AssemblyTrace;
  /**
   * Content-hash `res_<hex>` entries that were spilled into `preview+ref` or
   * `masked` projections during assembly, mapped to their serialized full text
   * so the kernel can sync them into `currentScratchpadStore` for `recall`.
   */
  readonly spilledRefs?: ReadonlyMap<string, string>;
}
