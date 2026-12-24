/**
 * TypeBox fragments shared by the chat-session config body (`api/chat.ts`) and
 * the run launch body (`api/runs.ts`). Both bodies spread {@link AgentConfigBodyFields},
 * so an agent-config field added here has the same shape on both surfaces
 * (pinned by `chat-runs-config-drift.test.ts` and `build-path-parity.test.ts`).
 */
import { t } from "elysia";

/** Guardrails: real detector switches + custom blocklist; thresholds are the legacy on/off encoding. */
export const GuardrailsBody = t.Object({
  enabled: t.Optional(t.Boolean()),
  injection: t.Optional(t.Boolean()),
  pii: t.Optional(t.Boolean()),
  toxicity: t.Optional(t.Boolean()),
  customBlocklist: t.Optional(t.Array(t.String())),
  injectionThreshold: t.Optional(t.Number()),
  piiThreshold: t.Optional(t.Number()),
  toxicityThreshold: t.Optional(t.Number()),
});

/** Host-shell options (`CortexShellOptions` in services/cortex-agent-config.ts). */
export const TerminalShellOptionsBody = t.Object({
  cwd: t.Optional(t.String()),
  allowUnsafeCwd: t.Optional(t.Boolean()),
  timeoutMs: t.Optional(t.Number()),
  maxOutputChars: t.Optional(t.Number()),
  commandAccess: t.Optional(t.Array(t.String())),
  sandbox: t.Optional(t.Union([t.Literal("host"), t.Literal("docker")])),
});

const ApprovalModeBody = t.Union([t.Literal("detach"), t.Literal("block")]);

/**
 * Durable execution (crash-resume). `approvalPolicy` here is the legacy home of
 * the approval gate, still accepted from older clients; `approvalPolicyOf` moves
 * it to the top-level {@link ApprovalPolicyBody}.
 */
export const DurableRunsBody = t.Object({
  enabled: t.Optional(t.Boolean()),
  checkpointEvery: t.Optional(t.Number()),
  dir: t.Optional(t.String()),
  approvalPolicy: t.Optional(
    t.Object({
      tools: t.Optional(t.Array(t.String())),
      mode: t.Optional(ApprovalModeBody),
    }),
  ),
});

/** The framework approval policy's data half (`AgentConfig.approvalPolicy`). */
export const ApprovalPolicyBody = t.Object({
  mode: t.Optional(ApprovalModeBody),
  tools: t.Optional(t.Array(t.String())),
  /** Shell command rules: `"git push"` gates `git push origin main`. */
  commands: t.Optional(t.Array(t.String())),
  /** System-1 approval judge options (deadline, model, ...); see `CortexAnswerForMe`. */
  answerForMe: t.Optional(
    t.Object({
      enabled: t.Optional(t.Boolean()),
      model: t.Optional(t.String()),
      minConfidence: t.Optional(t.Number()),
      timeoutMs: t.Optional(t.Number()),
      allowedEffects: t.Optional(t.Array(t.String())),
      system1Only: t.Optional(t.Boolean()),
    }),
  ),
});

/**
 * Every agent-config field a desk run and a chat session both accept. `RunConfigBody`
 * adds the run-launch inputs (prompt, agentName, variables); `ChatSessionConfigBody`
 * adds the chat-session switches (name, runId, enableTools, ...). Add a new builder
 * field HERE so both surfaces get it.
 */
export const AgentConfigBodyFields = {
  provider: t.Optional(t.String()),
  model: t.Optional(t.String()),
  systemPrompt: t.Optional(t.String()),
  temperature: t.Optional(t.Number()),
  maxTokens: t.Optional(t.Number()),
  numCtx: t.Optional(t.Number()),
  /** `null` clears a stored override back to auto (chat PATCH). */
  thinking: t.Optional(t.Union([t.Boolean(), t.Null()])),
  timeout: t.Optional(t.Number()),
  tools: t.Optional(t.Array(t.String())),
  additionalToolNames: t.Optional(t.String()),
  mcpServerIds: t.Optional(t.Array(t.String())),
  agentTools: t.Optional(t.Array(t.Unknown())),
  dynamicSubAgents: t.Optional(t.Object({ enabled: t.Boolean(), maxIterations: t.Optional(t.Number()), maxRecursionDepth: t.Optional(t.Number()),
    model: t.Optional(t.String()),
    charter: t.Optional(t.Boolean()),
    allowedModels: t.Optional(t.Array(t.String())),
    tools: t.Optional(t.Object({ allow: t.Optional(t.Array(t.String())), deny: t.Optional(t.Array(t.String())), access: t.Optional(t.Union([t.Literal("inherit"), t.Literal("read-only")])) })),
  })),
  strategy: t.Optional(t.String()),
  maxIterations: t.Optional(t.Number()),
  minIterations: t.Optional(t.Number()),
  strategySwitching: t.Optional(t.Boolean()),
  verificationStep: t.Optional(t.Union([t.Literal("none"), t.Literal("reflect")])),
  runtimeVerification: t.Optional(t.Boolean()),
  auditRationale: t.Optional(t.Boolean()),
  retryPolicy: t.Optional(
    t.Object({ enabled: t.Optional(t.Boolean()), maxRetries: t.Number(), backoffMs: t.Optional(t.Number()) }),
  ),
  fallbacks: t.Optional(
    t.Object({
      enabled: t.Optional(t.Boolean()),
      providers: t.Optional(t.Array(t.String())),
      errorThreshold: t.Optional(t.Number()),
    }),
  ),
  metaTools: t.Optional(
    t.Object({
      enabled: t.Optional(t.Boolean()),
      brief: t.Optional(t.Boolean()),
      find: t.Optional(t.Boolean()),
      pulse: t.Optional(t.Boolean()),
      recall: t.Optional(t.Boolean()),
      harnessSkill: t.Optional(t.Boolean()),
      todo: t.Optional(t.Boolean()),
      todoGuidance: t.Optional(t.Object({ reminder: t.Optional(t.Boolean()), systemLine: t.Optional(t.Boolean()) })),
    }),
  ),
  observability: t.Optional(t.Object({ checklist: t.Optional(t.Boolean()) })),
  observabilityVerbosity: t.Optional(
    t.Union([t.Literal("off"), t.Literal("minimal"), t.Literal("normal"), t.Literal("verbose")]),
  ),
  terminalTools: t.Optional(t.Boolean()),
  terminalShellAdditionalCommands: t.Optional(t.String()),
  terminalShellAllowedCommands: t.Optional(t.String()),
  terminalShellOptions: t.Optional(TerminalShellOptionsBody),
  /** Absolute existing directory for file tools + shell (`.withTools({ workspace })`); "" clears it (chat PATCH). */
  workspace: t.Optional(t.String()),
  /** Extra directories beside the workspace (`.withTools({ additionalRoots })`); `[]` clears them (chat PATCH). */
  additionalRoots: t.Optional(
    t.Array(t.Object({ path: t.String(), access: t.Optional(t.Union([t.Literal("read"), t.Literal("read-write")])) })),
  ),
  taskContext: t.Optional(t.Record(t.String(), t.String())),
  healthCheck: t.Optional(t.Boolean()),
  memory: t.Optional(
    t.Object({ working: t.Optional(t.Boolean()), episodic: t.Optional(t.Boolean()), semantic: t.Optional(t.Boolean()) }),
  ),
  contextSynthesis: t.Optional(
    t.Union([t.Literal("auto"), t.Literal("template"), t.Literal("llm"), t.Literal("none")]),
  ),
  guardrails: t.Optional(GuardrailsBody),
  persona: t.Optional(
    t.Object({
      enabled: t.Optional(t.Boolean()),
      name: t.Optional(t.String()),
      role: t.Optional(t.String()),
      background: t.Optional(t.String()),
      instructions: t.Optional(t.String()),
      tone: t.Optional(t.String()),
      /** A list; an older client's comma string is still accepted. */
      traits: t.Optional(t.Union([t.Array(t.String()), t.String()])),
      responseStyle: t.Optional(t.String()),
    }),
  ),
  /** Framework `withSkills({ paths, activate, global, workspace })`; pins are skill names; only `workspace: false` is kept. */
  skills: t.Optional(
    t.Object({
      paths: t.Optional(t.Array(t.String())),
      activate: t.Optional(t.Array(t.String())),
      global: t.Optional(t.Boolean()),
      workspace: t.Optional(t.Boolean()),
    }),
  ),
  /** Typed structured output (`.withOutputSchema`): a JSON Schema object. */
  outputSchema: t.Optional(t.Record(t.String(), t.Unknown())),
  /** `.withOutputSchema(schema, { onParseFail })`: "degrade" (framework default) or "throw". */
  outputSchemaOnParseFail: t.Optional(t.Union([t.Literal("degrade"), t.Literal("throw")])),
  harness: t.Optional(t.Record(t.String(), t.Unknown())),
  documents: t.Optional(
    t.Array(
      t.Object({
        source: t.Optional(t.String()),
        content: t.Optional(t.String()),
        format: t.Optional(t.String()),
        chunkStrategy: t.Optional(t.String()),
        maxChunkSize: t.Optional(t.Number()),
      }),
    ),
  ),
  budget: t.Optional(t.Object({ tokenLimit: t.Optional(t.Number()), costLimit: t.Optional(t.Number()) })),
  grounding: t.Optional(
    t.Object({ mode: t.Union([t.Literal("warn"), t.Literal("block")]), tolerance: t.Optional(t.Number()) }),
  ),
  fabricationGuard: t.Optional(t.Union([t.Literal("off"), t.Literal("warn"), t.Literal("block")])),
  /** Judgment backend (`.withJudgment()`); read by `parseCortexJudgmentConfig`, which drops anything not enabled. */
  judgment: t.Optional(t.Record(t.String(), t.Unknown())),
  modelRouting: t.Optional(
    t.Object({
      enabled: t.Optional(t.Boolean()),
      minTier: t.Optional(t.Union([t.Literal("haiku"), t.Literal("sonnet"), t.Literal("opus")])),
      tierModels: t.Optional(t.Record(t.String(), t.String())),
    }),
  ),
  /** Generic framework-config overrides (nested partial AgentConfig), deep-merged under curated fields. */
  rawConfig: t.Optional(t.Record(t.String(), t.Unknown())),
  durableRuns: t.Optional(DurableRunsBody),
  approvalPolicy: t.Optional(ApprovalPolicyBody),
  /** Cortex asks before risky tools (file-write, code-execute, shell...) unless this is `false`. */
  askBeforeRiskyTools: t.Optional(t.Boolean()),
  /** Canonical 5-mode Tool Posture (`read-only` | `require-approval` | `edits-only` | `auto` | `answer-for-me`) plus legacy `explicit`. */
  toolPosture: t.Optional(
    t.Union([
      t.Literal("read-only"),
      t.Literal("require-approval"),
      t.Literal("edits-only"),
      t.Literal("auto"),
      t.Literal("answer-for-me"),
      t.Literal("explicit"),
    ]),
  ),
};
