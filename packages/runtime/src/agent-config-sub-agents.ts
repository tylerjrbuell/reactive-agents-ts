/**
 * Agent-file schema for `dynamicSubAgents`, the `.withDynamicSubAgents(options)`
 * keys. Kept out of agent-config.ts so that file stays under the giant-file
 * bar. The option type is `DynamicSubAgentOptions` in
 * `builder/build-effect/sub-agent-delegation-policy.ts`; keep them in step.
 */
import { Schema } from "effect";

/** Tool access for a delegated child: all it was offered, or only read-only tools (default `"inherit"`). */
export const SubAgentAccessSchema = Schema.Literal("inherit", "read-only");

/** `.withDynamicSubAgents(options)`. Present (even `{}`) = enabled. */
export const DynamicSubAgentsConfigSchema = Schema.Struct({
  maxIterations: Schema.optional(Schema.Number),
  maxRecursionDepth: Schema.optional(Schema.Number),
  /** Model sub-agents run on when the spawn call names none (default: the parent's). */
  model: Schema.optional(Schema.String),
  /** Models the parent's LLM may pick per spawn. Unset: it cannot choose. */
  allowedModels: Schema.optional(Schema.Array(Schema.String)),
  /** Open each child's prompt with the delegate charter (opt-in, default false = the bare directive; the ablation rejected it as default-on). */
  charter: Schema.optional(Schema.Boolean),
  /** Tool timeout in ms for a blocking spawn-agent / spawn-agents call (default: the tools defaults, 600s / 900s). */
  timeoutMs: Schema.optional(Schema.Number),
  /** Max concurrent background sub-agents per run (default: 2 on local tier / ollama, 6 on non-local). */
  maxConcurrentBackground: Schema.optional(Schema.Number),
  /** Tool access for sub-agents: deny always wins, allow narrows (empty = none). */
  tools: Schema.optional(
    Schema.Struct({
      allow: Schema.optional(Schema.Array(Schema.String)),
      deny: Schema.optional(Schema.Array(Schema.String)),
      access: Schema.optional(SubAgentAccessSchema),
    }),
  ),
});
