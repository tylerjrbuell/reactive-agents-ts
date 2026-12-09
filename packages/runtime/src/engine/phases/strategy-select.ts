import { Effect } from "effect";
import { extractIntentText } from "../util.js";
import { StrategySelectorService } from "@reactive-agents/reactive-intelligence";
import type { Phase } from "../phase.js";
import { executorStrategy, readPlanExec, readPlanOnly } from "../../agent/plan-executor.js";

const StrategySelectorTag = StrategySelectorService;

export const strategySelect: Phase = {
  name: "strategy-select",

  run: (ctx, deps) =>
    Effect.gen(function* () {
      const selectorOpt = yield* Effect.serviceOption(StrategySelectorTag);
      const fallback = deps.config.defaultStrategy ?? "reactive";

      const strategy =
        selectorOpt._tag === "Some"
          ? yield* selectorOpt.value
              .select(
                {
                  taskDescription: extractIntentText(deps.task.input, deps.task.metadata),
                  taskType: deps.task.type,
                  complexity: 0.5,
                  urgency: 0.5,
                  // Threaded so StrategySelectorLive (reactive-intelligence)
                  // can derive the SAME `${modelId}:${taskCategory}` context
                  // bucket the bandit's write side (learning-engine.ts) uses.
                  // Matches the modelId resolution pattern used elsewhere in
                  // execution-engine.ts (e.g. line ~1625).
                  modelId: String(ctx.selectedModel ?? deps.config.defaultModel ?? "unknown"),
                },
                ctx.memoryContext,
              )
              .pipe(Effect.catchAll(() => Effect.succeed(fallback)))
          : fallback;

      // A supplied plan (`agent.execute(plan)`) picks its executor: blueprint / plan-execute-reflect, or the loop (no override).
      const planned = executorStrategy(readPlanExec(deps.task), strategy);
      // `agent.plan({ strategy })` names the strategy whose planner runs (it wins over the selector; adaptive would spend a classify call).
      return { ...ctx, selectedStrategy: readPlanOnly(deps.task) ?? planned ?? strategy };
    }),
};
