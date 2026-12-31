/**
 * Per-run skill resolution (skills spec step 2,
 * wiki/Architecture/Design-Specs/2026-11-06-skills-and-extension-model.md §4).
 *
 * Runs once per run, BEFORE `AgentStarted`, so `run-started.config.skills`
 * can record what the run saw; `skill-postprocess.ts` consumes the result
 * after bootstrap.
 *
 * - Root: the run's bound file root (run `workspace` > `.withTools({ workspace })`
 *   > ambient `withFileRoot()`), else the agent's fallback root
 *   (`skillDiscoveryRoot`, else `process.cwd()`).
 * - Globals: only with `.withSkills({ global: true })`.
 * - Workspace dirs: skipped with `.withSkills({ workspace: false })` (the
 *   resolver's `includeWorkspace: false`, set at layer construction).
 * - Pins: builder `activate` plus the run's `run(task, { skills: { activate } })`.
 *
 * Without {@link AgentSkills} (a resolver supplied some other way) the
 * resolver runs on its own config and no record is produced; its activatable
 * skills still reach the run.
 */
import { Effect, Option } from "effect";
import { createHash } from "node:crypto";
import type { SkillActivated, SkillRecord, Task } from "@reactive-agents/core";
import { getRunSlot } from "@reactive-agents/core/internal/run-scope";
import {
  SkillResolverService,
  skillScanPaths,
  type ResolvedSkills,
} from "@reactive-agents/reactive-intelligence";
import { ToolService } from "@reactive-agents/tools";
import { capturedFileRoot, fileRootSlot } from "@reactive-agents/tools/internal/run-slots";
import type { ReactiveAgentsConfig } from "../../types.js";
import { extractIntentText } from "../util.js";
import { AgentSkills, SKILLS_ACTIVATE_CONTEXT_KEY } from "../../runtime-skills-layer.js";
import type { ActivatableSkillEntry } from "./skill-activatable.js";

/** The `run-started.config.skills` record. Names and hashes only, never bodies. */
export interface RunSkillsRecord {
  /** Directories scanned, in precedence order (earlier wins). */
  readonly roots: readonly string[];
  /** Every catalog skill, sorted by name; `sha256` is of the skill body (instructions). */
  readonly catalog: readonly { readonly name: string; readonly sha256: string }[];
  /** Pinned skill names: builder `activate` then the run's `skills.activate`, deduped. */
  readonly pinned: readonly string[];
  /** Present (`false`) only with `.withSkills({ workspace: false })`: the default workspace dirs were skipped. */
  readonly workspace?: false;
}

export interface RunSkills {
  readonly resolved: ResolvedSkills;
  /** `<available_skills>` catalog XML (empty when nothing resolved). */
  readonly catalogXml: string;
  /** Present only when skills are configured via {@link AgentSkills}. */
  readonly record?: RunSkillsRecord;
  /**
   * Skills `activate-skill` may load (skill-activatable.ts), from the
   * resolver's `activatable` map: every catalog skill, learned ones included.
   */
  readonly activatable: readonly ActivatableSkillEntry[];
  /**
   * Skill names auto-activated by the resolver at bootstrap (relevance-matched
   * or builder-pinned), excluding explicit per-turn `options.skills.activate` pins.
   */
  readonly bootstrapAutoActivated?: readonly string[];
}

const EMPTY: ResolvedSkills = { all: [], autoActivate: [], catalog: [], activatable: new Map() };

export const readRunSkillPins = (task: Pick<Task, "metadata">): readonly string[] => {
  const raw = (task.metadata?.context as Record<string, unknown> | undefined)?.[SKILLS_ACTIVATE_CONTEXT_KEY];
  return Array.isArray(raw) ? raw.filter((n): n is string => typeof n === "string" && n.length > 0) : [];
};

/**
 * Add run-pinned skills (matched case-insensitively against `all`) to
 * `autoActivate`, keeping the resolver's order and skipping duplicates.
 * Prerequisite expansion is the resolver's (builder pins get it; run pins do
 * not, until `resolve()` accepts per-call pins).
 */
export const withRunPins = (resolved: ResolvedSkills, pins: readonly string[]): ResolvedSkills => {
  if (pins.length === 0) return resolved;
  const wanted = new Set(pins.map((n) => n.toLowerCase()));
  const have = new Set(resolved.autoActivate.map((s) => s.name));
  const added = resolved.all.filter((s) => wanted.has(s.name.toLowerCase()) && !have.has(s.name));
  return added.length === 0 ? resolved : { ...resolved, autoActivate: [...resolved.autoActivate, ...added] };
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * One `SkillActivated` (trigger `"bootstrap"`, iteration 0) per skill this run
 * injected in full at bootstrap: builder and run pins plus the resolver's
 * task-relevant picks (`resolved.autoActivate`). `sha256` is the body hash the
 * run's `run-started.config.skills` catalog records, so the event and the
 * record name the same skill version. Pure.
 *
 * The kernel publishes `SkillActivated` only for skills the model loads with
 * `activate-skill` (trigger `"model"`), so bootstrap activations are never
 * published twice.
 */
export const bootstrapSkillActivations = (
  runSkills: RunSkills,
  taskId: string,
): readonly SkillActivated[] => {
  const recorded = new Map((runSkills.record?.catalog ?? []).map((c) => [c.name, c.sha256]));
  return runSkills.resolved.autoActivate.map((s) => ({
    _tag: "SkillActivated" as const,
    skillName: s.name,
    version: s.version ?? 1,
    trigger: "bootstrap" as const,
    iteration: 0,
    confidence: String(s.confidence ?? "unrated"),
    taskId,
    sha256: recorded.get(s.name) ?? sha256(s.instructions ?? ""),
  }));
};

export const buildRunSkillsRecord = (args: {
  readonly roots: readonly string[];
  readonly catalog: readonly SkillRecord[];
  readonly pinned: readonly string[];
  readonly workspace?: boolean;
}): RunSkillsRecord => ({
  roots: [...args.roots],
  catalog: args.catalog
    .map((s) => ({ name: s.name, sha256: sha256(s.instructions ?? "") }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  pinned: Array.from(new Set(args.pinned)),
  ...(args.workspace === false ? { workspace: false as const } : {}),
});

const MAX_CATALOG_WITH_ACTIVE_CHARS = 650;
const CATALOG_CLOSING_TAG = "</available_skills>";

const appendActiveSkillsToCatalog = (
  catalogXml: string,
  unloaded: readonly SkillRecord[],
  loaded: ReadonlySet<string>,
): string => {
  if (!catalogXml || loaded.size === 0 || !catalogXml.endsWith(CATALOG_CLOSING_TAG)) {
    return catalogXml;
  }
  const activeNames = [...loaded].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const activeList = activeNames.join(", ");
  const head = catalogXml.slice(0, -CATALOG_CLOSING_TAG.length);

  if (!catalogXml.includes("\n")) {
    return `${head}; active: ${activeList}${CATALOG_CLOSING_TAG}`;
  }

  const sep = head.endsWith("\n") ? "" : "\n";
  const multiLine = `${head}${sep}active: ${activeList}\n${CATALOG_CLOSING_TAG}`;
  if (multiLine.length <= MAX_CATALOG_WITH_ACTIVE_CHARS) {
    return multiLine;
  }

  const unloadedNames = [...new Set(unloaded.map((s) => s.name))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `<available_skills count="${unloadedNames.length}">activate-skill accepts any of: ${unloadedNames.join(", ")}; active: ${activeList}${CATALOG_CLOSING_TAG}`;
};

/** Resolve this run's skills; `undefined` when no `SkillResolverService` is registered. */
export const resolveRunSkills = (args: {
  readonly task: Task;
  readonly config: ReactiveAgentsConfig;
  readonly modelId: string;
}): Effect.Effect<RunSkills | undefined, never> => {
  const { task, config, modelId } = args;
  return Effect.gen(function* () {
    const resolverOpt = yield* Effect.serviceOption(SkillResolverService);
    if (Option.isNone(resolverOpt)) return undefined;
    const resolver = resolverOpt.value;
    const settings = Option.getOrUndefined(yield* Effect.serviceOption(AgentSkills));
    const toolServiceOpt = yield* Effect.serviceOption(ToolService);
    const progressiveDisclosure =
      Option.isSome(toolServiceOpt) && !config.forbiddenTools?.includes("activate-skill");
    const bound = (yield* getRunSlot(fileRootSlot)) ?? capturedFileRoot();
    const root = bound ?? settings?.fallbackRoot;
    const runPins = readRunSkillPins(task);

    let bootstrapAutoActivated: readonly string[] = [];
    const runPinsLower = new Set(runPins.map((n) => n.toLowerCase()));
    const resolved = yield* resolver
      .resolve({
        taskDescription: extractIntentText(task.input, task.metadata),
        modelId,
        agentId: config.agentId,
        ...(root !== undefined ? { root } : {}),
        ...(settings ? { includeGlobal: settings.global } : {}),
        ...(progressiveDisclosure ? { progressiveDisclosure: true } : {}),
      })
      .pipe(
        Effect.map((r) => {
          bootstrapAutoActivated = r.autoActivate
            .map((s) => s.name)
            .filter((n) => !runPinsLower.has(n.toLowerCase()));
          return withRunPins(r, runPins);
        }),
        Effect.catchAll(() => Effect.succeed(EMPTY)),
      );

    const loaded = new Set(resolved.autoActivate.map((s) => s.name));
    const unloaded = resolved.catalog.filter((s) => !loaded.has(s.name));
    const rawCatalogXml = unloaded.length > 0 ? resolver.generateCatalogXml(unloaded) : "";
    const catalogXml = appendActiveSkillsToCatalog(rawCatalogXml, unloaded, loaded);
    const scanRoot = root ?? process.cwd();
    const scanOptions = {
      agentId: config.agentId,
      global: settings?.global === true,
      workspace: settings?.workspace !== false,
    };
    const record = settings
      ? buildRunSkillsRecord({
          roots: skillScanPaths(scanRoot, settings.paths, scanOptions),
          catalog: resolved.catalog,
          pinned: [...settings.activate, ...runPins],
          workspace: settings.workspace,
        })
      : undefined;
    // The resolver pairs every catalog skill with what activate-skill needs,
    // from the same list as the catalog, so the two cannot disagree.
    const activatable: readonly ActivatableSkillEntry[] = [...resolved.activatable].map(([name, s]) => ({
      name,
      ...s,
    }));
    return { resolved, catalogXml, activatable, bootstrapAutoActivated, ...(record ? { record } : {}) };
  });
};
