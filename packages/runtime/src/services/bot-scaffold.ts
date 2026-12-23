/**
 * bot-scaffold.ts — Standard automation bot & reflex scaffolding blueprints
 * and readiness validation across all 7 Orca automation parity standards:
 *   1. Event / webhook / schedule / poller trigger
 *   2. Zero-token precheck gate (command + timeout or delta/matcher)
 *   3. Missed-run grace window & catch-up policy
 *   4. Session mode (`new-thread` | `home-chat` | `reuse-thread`)
 *   5. Execution target (model, effort, workspace, tool posture)
 *   6. Result routing (`home-chat` | `inbox` | `silent-unless-alert` + `letAutonomicReact`)
 *   7. Deduplication, rate caps, and circuit-breaker guardrails
 */
import { Schema } from "effect";

export const BOT_BLUEPRINT_IDS = [
  "ci-failure-responder",
  "pr-review-triage",
  "connector-delta-watcher",
  "scheduled-digest-monitor",
  "webhook-incident-router",
] as const;

export const BotBlueprintIdSchema = Schema.Literal(...BOT_BLUEPRINT_IDS);
export type BotBlueprintId = typeof BotBlueprintIdSchema.Type;

export const ScaffoldTriggerKindSchema = Schema.Literal(
  "event",
  "webhook",
  "schedule",
  "mcp_poll",
  "delta_poll",
  "local_watch",
  "manual",
);
export type ScaffoldTriggerKind = typeof ScaffoldTriggerKindSchema.Type;

export const ScaffoldRunContextSchema = Schema.Literal("new-thread", "home-chat", "reuse-thread");
export type ScaffoldRunContext = typeof ScaffoldRunContextSchema.Type;

export const ScaffoldDeliveryTargetSchema = Schema.Literal(
  "home-chat",
  "inbox",
  "silent-unless-alert",
);
export type ScaffoldDeliveryTarget = typeof ScaffoldDeliveryTargetSchema.Type;

export const ScaffoldCatchUpModeSchema = Schema.Literal("skip", "fire-once", "fire-all");
export type ScaffoldCatchUpMode = typeof ScaffoldCatchUpModeSchema.Type;

export const ScaffoldEffortSchema = Schema.Literal("low", "medium", "high", "max");
export type ScaffoldEffort = typeof ScaffoldEffortSchema.Type;

export const ScaffoldToolPostureSchema = Schema.Literal(
  "read-only",
  "require-approval",
  "edits-only",
  "auto",
  "answer-for-me",
  "explicit",
);
export type ScaffoldToolPosture = typeof ScaffoldToolPostureSchema.Type;

/** Standard Autonomic bot manifest fields produced by {@link buildBotScaffold}. */
export interface BotScaffoldBotSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly soul: string;
  readonly toolPosture: ScaffoldToolPosture;
  readonly provider?: string;
  readonly model?: string;
}

/** Standard Reflex trigger manifest fields produced by {@link buildBotScaffold}. */
export interface BotScaffoldTriggerSpec {
  readonly name: string;
  readonly kind: ScaffoldTriggerKind;
  readonly enabled: boolean;
  readonly config: {
    readonly eventName?: string;
    readonly cron?: string;
    readonly timezone?: string;
    readonly catchUp?: {
      readonly mode: ScaffoldCatchUpMode;
      readonly graceMs: number;
      readonly maxFires?: number;
    };
    readonly runContext: ScaffoldRunContext;
    readonly modelOverride?: { readonly provider?: string; readonly model?: string } | null;
    readonly effortOverride?: ScaffoldEffort;
    readonly workspaceOverride?: string;
    readonly delivery: {
      readonly target: ScaffoldDeliveryTarget;
      readonly letAutonomicReact: boolean;
      readonly targetBotId?: string;
    };
  };
  readonly flowControl: {
    readonly precheckEnabled: boolean;
    readonly precheckCommand?: string;
    readonly precheckTimeoutMs?: number;
    readonly dedupeKeyTemplate?: string;
    readonly cooldownSeconds?: number;
    readonly rateLimitPerHour?: number;
    readonly maxConsecutiveFailures?: number;
  };
  readonly promptTemplate: string;
}

/** Complete scaffolded Automation Bot + Reflex manifest. */
export interface BotScaffoldManifest {
  readonly blueprintId: BotBlueprintId;
  readonly bot: BotScaffoldBotSpec;
  readonly triggers: readonly BotScaffoldTriggerSpec[];
}

/** Optional overrides accepted by {@link buildBotScaffold}. */
export interface BuildBotScaffoldOverrides {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly soul?: string;
  readonly toolPosture?: ScaffoldToolPosture;
  readonly provider?: string;
  readonly model?: string;
  readonly eventName?: string;
  readonly cron?: string;
  readonly timezone?: string;
  readonly precheckCommand?: string;
  readonly precheckTimeoutMs?: number;
  readonly graceMs?: number;
  readonly catchUpMode?: ScaffoldCatchUpMode;
  readonly runContext?: ScaffoldRunContext;
  readonly effortOverride?: ScaffoldEffort;
  readonly workspaceOverride?: string;
  readonly deliveryTarget?: ScaffoldDeliveryTarget;
  readonly letAutonomicReact?: boolean;
  readonly targetBotId?: string;
  readonly dedupeKeyTemplate?: string;
  readonly cooldownSeconds?: number;
  readonly rateLimitPerHour?: number;
  readonly maxConsecutiveFailures?: number;
  readonly promptTemplate?: string;
}

export interface AutomationReadinessIssue {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly triggerName?: string;
  readonly message: string;
}

export interface AutomationReadinessReport {
  readonly ready: boolean;
  readonly errors: readonly AutomationReadinessIssue[];
  readonly warnings: readonly AutomationReadinessIssue[];
}

const DEFAULT_GRACE_MS = 12 * 60 * 60 * 1000;

interface BlueprintDefaults {
  readonly defaultId: string;
  readonly defaultName: string;
  readonly description: string;
  readonly soul: string;
  readonly toolPosture: ScaffoldToolPosture;
  readonly triggerName: string;
  readonly kind: ScaffoldTriggerKind;
  readonly eventName?: string;
  readonly cron?: string;
  readonly precheckCommand?: string;
  readonly precheckTimeoutMs?: number;
  readonly runContext: ScaffoldRunContext;
  readonly effortOverride: ScaffoldEffort;
  readonly deliveryTarget: ScaffoldDeliveryTarget;
  readonly letAutonomicReact: boolean;
  readonly dedupeKeyTemplate: string;
  readonly cooldownSeconds: number;
  readonly rateLimitPerHour: number;
  readonly maxConsecutiveFailures: number;
  readonly promptTemplate: string;
}

const BLUEPRINTS: Readonly<Record<BotBlueprintId, BlueprintDefaults>> = {
  "ci-failure-responder": {
    defaultId: "ci-failure-responder",
    defaultName: "CI Failure Responder",
    description: "Investigates CI failures with zero-token precheck and routes concise root-cause briefs.",
    soul: "You are a disciplined CI triage engineer. Inspect failing logs and recent commits before suggesting fixes, and keep alerts actionable.",
    toolPosture: "read-only",
    triggerName: "On CI failure",
    kind: "event",
    eventName: "ci.run.failed",
    precheckCommand: "git rev-parse --is-inside-work-tree",
    precheckTimeoutMs: 5_000,
    runContext: "new-thread",
    effortOverride: "medium",
    deliveryTarget: "home-chat",
    letAutonomicReact: true,
    dedupeKeyTemplate: "ci-{{event.payload.sha}}",
    cooldownSeconds: 300,
    rateLimitPerHour: 12,
    maxConsecutiveFailures: 3,
    promptTemplate: "Triage CI failure for {{event.payload.workflow}} on {{event.payload.branch}} ({{event.payload.sha}}).",
  },
  "pr-review-triage": {
    defaultId: "pr-review-triage",
    defaultName: "PR Review Triage",
    description: "Triages newly opened pull requests with deduplication and passive Home Chat summaries.",
    soul: "You are a senior code reviewer. Summarize diff risk, test coverage, and policy compliance concisely.",
    toolPosture: "read-only",
    triggerName: "On PR opened",
    kind: "event",
    eventName: "vcs.pr.opened",
    runContext: "new-thread",
    effortOverride: "medium",
    deliveryTarget: "home-chat",
    letAutonomicReact: false,
    dedupeKeyTemplate: "pr-{{event.payload.pull_request.number}}",
    cooldownSeconds: 180,
    rateLimitPerHour: 20,
    maxConsecutiveFailures: 3,
    promptTemplate: "Review PR #{{event.payload.pull_request.number}}: {{event.payload.pull_request.title}}.",
  },
  "connector-delta-watcher": {
    defaultId: "connector-delta-watcher",
    defaultName: "Connector Delta Watcher",
    description: "Watches external connector deltas at zero idle tokens and wakes only on actionable changes.",
    soul: "You are a calm operational monitor. Surface only genuine changes and suppress noise.",
    toolPosture: "read-only",
    triggerName: "Connector delta watch",
    kind: "mcp_poll",
    runContext: "reuse-thread",
    effortOverride: "low",
    deliveryTarget: "silent-unless-alert",
    letAutonomicReact: false,
    dedupeKeyTemplate: "delta-{{event.payload.id}}",
    cooldownSeconds: 120,
    rateLimitPerHour: 30,
    maxConsecutiveFailures: 4,
    promptTemplate: "Inspect connector update {{event.name}} for item {{event.payload.id}}.",
  },
  "scheduled-digest-monitor": {
    defaultId: "scheduled-digest-monitor",
    defaultName: "Scheduled Digest Monitor",
    description: "Runs on a cron schedule with a 12h missed-run grace window and optional precheck gate.",
    soul: "You are a reliable digest analyst. Produce concise, scannable status reports and escalate anomalies.",
    toolPosture: "read-only",
    triggerName: "Weekday morning digest",
    kind: "schedule",
    cron: "0 9 * * 1-5",
    runContext: "home-chat",
    effortOverride: "low",
    deliveryTarget: "home-chat",
    letAutonomicReact: false,
    dedupeKeyTemplate: "digest-{{trigger.id}}",
    cooldownSeconds: 300,
    rateLimitPerHour: 4,
    maxConsecutiveFailures: 3,
    promptTemplate: "Generate scheduled digest for {{trigger.name}} at {{now}}.",
  },
  "webhook-incident-router": {
    defaultId: "webhook-incident-router",
    defaultName: "Webhook Incident Router",
    description: "Receives signed webhooks, deduplicates bursts, and routes alerts to Home Chat or Inbox.",
    soul: "You are an incident responder. Correlate incoming webhook alerts, assess severity, and recommend immediate mitigation.",
    toolPosture: "read-only",
    triggerName: "Signed webhook ingress",
    kind: "webhook",
    runContext: "new-thread",
    effortOverride: "high",
    deliveryTarget: "inbox",
    letAutonomicReact: true,
    dedupeKeyTemplate: "wh-{{event.name}}-{{event.payload.id}}",
    cooldownSeconds: 60,
    rateLimitPerHour: 30,
    maxConsecutiveFailures: 5,
    promptTemplate: "Handle webhook {{event.name}}: {{event.payload.summary}}.",
  },
};

/**
 * Build a standard, 7-capability-compliant Autonomic + Reflex manifest from a
 * named blueprint and optional overrides.
 */
export function buildBotScaffold(
  blueprintId: BotBlueprintId,
  overrides: BuildBotScaffoldOverrides = {},
): BotScaffoldManifest {
  const bp = BLUEPRINTS[blueprintId];
  const botId = (overrides.id?.trim() || bp.defaultId).toLowerCase();
  const botName = overrides.name?.trim() || bp.defaultName;
  const kind = bp.kind;
  const graceMs = overrides.graceMs ?? DEFAULT_GRACE_MS;
  const catchUpMode = overrides.catchUpMode ?? "fire-once";

  const trigger: BotScaffoldTriggerSpec = {
    name: bp.triggerName,
    kind,
    enabled: true,
    config: {
      ...(kind === "event"
        ? { eventName: overrides.eventName?.trim() || bp.eventName || "ci.run.failed" }
        : {}),
      ...(kind === "schedule"
        ? {
            cron: overrides.cron?.trim() || bp.cron || "0 9 * * 1-5",
            timezone: overrides.timezone?.trim() || "UTC",
            catchUp: { mode: catchUpMode, graceMs, maxFires: 5 },
          }
        : {}),
      runContext: overrides.runContext ?? bp.runContext,
      ...((overrides.provider || overrides.model)
        ? {
            modelOverride: {
              ...(overrides.provider ? { provider: overrides.provider } : {}),
              ...(overrides.model ? { model: overrides.model } : {}),
            },
          }
        : {}),
      effortOverride: overrides.effortOverride ?? bp.effortOverride,
      ...(overrides.workspaceOverride?.trim()
        ? { workspaceOverride: overrides.workspaceOverride.trim() }
        : {}),
      delivery: {
        target: overrides.deliveryTarget ?? bp.deliveryTarget,
        letAutonomicReact: overrides.letAutonomicReact ?? bp.letAutonomicReact,
        ...(overrides.targetBotId?.trim() ? { targetBotId: overrides.targetBotId.trim() } : {}),
      },
    },
    flowControl: {
      precheckEnabled: true,
      ...(overrides.precheckCommand?.trim() || bp.precheckCommand
        ? { precheckCommand: overrides.precheckCommand?.trim() || bp.precheckCommand }
        : {}),
      ...(overrides.precheckTimeoutMs !== undefined || bp.precheckTimeoutMs !== undefined
        ? { precheckTimeoutMs: overrides.precheckTimeoutMs ?? bp.precheckTimeoutMs }
        : {}),
      dedupeKeyTemplate: overrides.dedupeKeyTemplate?.trim() || bp.dedupeKeyTemplate,
      cooldownSeconds: overrides.cooldownSeconds ?? bp.cooldownSeconds,
      rateLimitPerHour: overrides.rateLimitPerHour ?? bp.rateLimitPerHour,
      maxConsecutiveFailures: overrides.maxConsecutiveFailures ?? bp.maxConsecutiveFailures,
    },
    promptTemplate: overrides.promptTemplate?.trim() || bp.promptTemplate,
  };

  return {
    blueprintId,
    bot: {
      id: botId,
      name: botName,
      description: overrides.description?.trim() || bp.description,
      soul: overrides.soul?.trim() || bp.soul,
      toolPosture: overrides.toolPosture ?? bp.toolPosture,
      ...(overrides.provider?.trim() ? { provider: overrides.provider.trim() } : {}),
      ...(overrides.model?.trim() ? { model: overrides.model.trim() } : {}),
    },
    triggers: [trigger],
  };
}

/**
 * Validate whether an Autonomic bot and its Reflex triggers satisfy the 7
 * automation parity standards (trigger, precheck, grace, session mode,
 * target config, result routing, and dedupe/rate guardrails).
 */
export function validateBotScaffoldReadiness(input: {
  readonly botId: string;
  readonly triggers: readonly {
    readonly name: string;
    readonly kind: string;
    readonly enabled?: boolean | undefined;
    readonly config?: {
      readonly cron?: string | undefined;
      readonly catchUp?: { readonly mode?: string | undefined; readonly graceMs?: number | undefined } | undefined;
      readonly runContext?: string | undefined;
      readonly delivery?: { readonly target?: string | undefined; readonly letAutonomicReact?: boolean | undefined } | undefined;
    } | undefined;
    readonly flowControl?: {
      readonly precheckEnabled?: boolean | undefined;
      readonly precheckCommand?: string | undefined;
      readonly dedupeKeyTemplate?: string | undefined;
      readonly cooldownSeconds?: number | undefined;
      readonly rateLimitPerHour?: number | undefined;
      readonly maxConsecutiveFailures?: number | undefined;
    } | undefined;
    readonly promptTemplate?: string | undefined;
  }[];
}): AutomationReadinessReport {
  const errors: AutomationReadinessIssue[] = [];
  const warnings: AutomationReadinessIssue[] = [];

  if (!input.botId.trim()) {
    errors.push({ severity: "error", code: "missing-bot-id", message: "Bot ID must be non-empty." });
  }
  if (input.triggers.length === 0) {
    errors.push({
      severity: "error",
      code: "no-triggers",
      message: "Automation bot has no Reflex triggers configured.",
    });
  }

  for (const t of input.triggers) {
    const cfg = t.config ?? {};
    const fc = t.flowControl ?? {};

    if (!t.promptTemplate || t.promptTemplate.trim() === "") {
      errors.push({
        severity: "error",
        code: "empty-prompt",
        triggerName: t.name,
        message: `Trigger "${t.name}" has an empty promptTemplate.`,
      });
    }
    if (fc.precheckEnabled === false) {
      warnings.push({
        severity: "warning",
        code: "precheck-disabled",
        triggerName: t.name,
        message: `Trigger "${t.name}" has zero-token precheck disabled.`,
      });
    }
    if (t.kind === "schedule" && cfg.catchUp?.graceMs === undefined) {
      warnings.push({
        severity: "warning",
        code: "missing-grace-window",
        triggerName: t.name,
        message: `Schedule trigger "${t.name}" does not declare config.catchUp.graceMs (missed-run grace window).`,
      });
    }
    if ((t.kind === "webhook" || t.kind === "event") && !fc.dedupeKeyTemplate?.trim()) {
      warnings.push({
        severity: "warning",
        code: "missing-dedupe-key",
        triggerName: t.name,
        message: `Trigger "${t.name}" (${t.kind}) has no flowControl.dedupeKeyTemplate.`,
      });
    }
    if (!cfg.runContext) {
      warnings.push({
        severity: "warning",
        code: "missing-run-context",
        triggerName: t.name,
        message: `Trigger "${t.name}" does not explicitly declare config.runContext.`,
      });
    }
    if (!cfg.delivery?.target) {
      warnings.push({
        severity: "warning",
        code: "missing-delivery-target",
        triggerName: t.name,
        message: `Trigger "${t.name}" does not declare config.delivery.target.`,
      });
    }
    if (fc.maxConsecutiveFailures === undefined && fc.rateLimitPerHour === undefined) {
      warnings.push({
        severity: "warning",
        code: "missing-guardrails",
        triggerName: t.name,
        message: `Trigger "${t.name}" has no circuit-breaker or hourly rate-limit guardrail.`,
      });
    }
  }

  return {
    ready: errors.length === 0,
    errors,
    warnings,
  };
}
