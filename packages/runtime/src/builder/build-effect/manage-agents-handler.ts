/**
 * manage-agents-handler.ts: the runtime side of the `manage-agents` tool.
 *
 * The tool contract (arguments, schema, `createManageAgentsHandler`) lives in
 * `@reactive-agents/tools`; this is the injected handler. It reads the calling
 * run's own {@link ChildAgents} registry (child-agents.ts) from the run scope,
 * so a model can reach only the sub-agents its own run started: a child that
 * may itself spawn gets its own registry and cannot see its parent's children.
 *
 * Every refusal is a plain text result the model can act on, never a throw.
 */
import { Effect } from "effect";
import type { ManageAgentsArgs, ManageAgentsHandler, SubAgentResult } from "@reactive-agents/tools";
import { getRunSlot } from "@reactive-agents/core/internal/run-scope";
import { childAgentsSlot, extractChildError, type ChildAgents, type FinishedChild } from "../../child-agents.js";
import type { SteeringReceipt } from "../../engine/steering-queue.js";

const TASK_CHARS = 120;

type ManageAgentsChildState = "running" | "completed" | "partial" | "failed" | "stopped" | "not_found";

const toChildState = (status: string): ManageAgentsChildState => {
  if (
    status === "running" ||
    status === "completed" ||
    status === "partial" ||
    status === "failed" ||
    status === "stopped"
  ) {
    return status;
  }
  return "not_found";
};

const cut = (task: string): string => (task.length > TASK_CHARS ? `${task.slice(0, TASK_CHARS - 1)}…` : task);

const liveIds = (reg: ChildAgents): string =>
  reg.list().length === 0 ? "none" : reg.list().map((c) => c.id).join(", ");

const finishedIdsSuffix = (reg: ChildAgents): string => {
  const ended = reg.finished();
  return ended.length === 0 ? "" : ` Finished sub-agents: ${ended.map((f) => `${f.id} (${f.status})`).join(", ")}.`;
};

/** What a blocking spawn returns for the child: the result without the `childId` carrier, plus concise `error`/`terminatedBy` on failure. */
const asBlockingResult = (
  f: FinishedChild,
): SubAgentResult & { readonly error?: string; readonly terminatedBy?: string } => {
  const { childId: _carrier, ...rest } = f.result;
  const err = extractChildError(f);
  const terminatedBy =
    !f.result.success && typeof f.terminatedBy === "string" && f.terminatedBy.trim().length > 0
      ? f.terminatedBy.trim()
      : undefined;
  return {
    ...rest,
    ...(err !== undefined ? { error: err } : {}),
    ...(terminatedBy !== undefined ? { terminatedBy } : {}),
  };
};

const steerOutcome = (name: string, id: string, receipt: SteeringReceipt): string => {
  if (receipt.accepted) return `Steering message queued for ${name} (${id}); it reads it at its next iteration.`;
  const why = {
    empty: "the message is empty",
    "too-long": "the message is too long",
    "queue-full": "its steering queue is full; wait for it to read what is queued",
    "no-live-run": "it has already ended and its result is reported back automatically",
  }[receipt.reason];
  return `Not delivered to ${name} (${id}): ${why}.`;
};

const noSuchChild = (reg: ChildAgents, id: string): string => {
  const ended = reg.finished().find((f) => f.id === id);
  if (ended !== undefined) {
    const err = extractChildError(ended);
    const errSuffix = err !== undefined ? ` Error: ${err}` : "";
    return `Sub-agent ${id} (${ended.name}) already ended (${ended.status}); its result is delivered automatically.${errSuffix}`;
  }
  return `No such sub-agent of this run: ${id}. Live sub-agents: ${liveIds(reg)}.${finishedIdsSuffix(reg)}`;
};

const needsId = (action: "steer" | "stop", reg: ChildAgents): string => {
  const finishedSuffix = finishedIdsSuffix(reg);
  const finishedHint =
    finishedSuffix.length > 0 && reg.list().length === 0
      ? " Do not steer or stop finished sub-agents; their results are reported back automatically."
      : "";
  return `manage-agents ${action} needs an id. Live sub-agents: ${liveIds(reg)}.${finishedSuffix}${finishedHint}`;
};

const awaitOutcome = (id: string | undefined, timeoutMs: number, reg: ChildAgents) =>
  Effect.map(reg.awaitBackground(id, timeoutMs), (awaited): unknown => {
    if (awaited === undefined) {
      const live = id !== undefined ? reg.get(id) : undefined;
      return live !== undefined
        ? `Sub-agent ${id} (${live.name}) was not started in the background, so there is no result to await. Steer or stop it instead.`
        : `No such background sub-agent of this run: ${id ?? ""}. Live sub-agents: ${liveIds(reg)}.${finishedIdsSuffix(reg)}`;
    }
    const now = Date.now();
    const running = awaited.running.map((c) => ({ id: c.id, name: c.name, status: "running" as const }));
    const results = awaited.finished.map(asBlockingResult);
    if (id !== undefined) {
      if (results[0] !== undefined) return results[0];
      const active = awaited.running[0];
      const elapsedMs = active !== undefined ? Math.max(0, now - active.startedAt) : 0;
      return {
        status: "running",
        childState: "running" as const,
        activeCount: running.length,
        running,
        timedOutAfterMs: timeoutMs,
        elapsedMs,
        next:
          `Still running after ${timeoutMs}ms wait (total elapsed ${elapsedMs}ms). ` +
          `Background sub-agents (id: ${id}) are auto-joined when your turn ends — do not poll; use "steer" to redirect or "stop" to cancel if stuck.`,
      };
    }
    if (results.length === 0 && running.length === 0) return "There are no background sub-agents to await.";
    const batchChildState: ManageAgentsChildState =
      running.length > 0 ? "running" : results.every((r) => r.success) ? "completed" : "failed";
    return {
      childState: batchChildState,
      activeCount: running.length,
      results,
      summary: {
        total: results.length,
        succeeded: results.filter((r) => r.success).length,
        failed: results.filter((r) => !r.success).length,
      },
      ...(running.length > 0
        ? {
            running,
            timedOutAfterMs: timeoutMs,
            next:
              `${running.length} sub-agent(s) still running (${running.map((c) => `${c.name} [${c.id}]`).join(", ")}). ` +
              `They are auto-joined when your turn ends — do not poll; use "steer" to redirect or "stop" to cancel if stuck.`,
          }
        : {}),
    };
  });

/** The `manage-agents` handler: acts on the calling run's own children. */
export const manageAgentsHandler: ManageAgentsHandler = (args: ManageAgentsArgs) =>
  Effect.gen(function* () {
    const reg = yield* getRunSlot(childAgentsSlot);
    switch (args.action) {
      case "list": {
        const now = Date.now();
        const endedList = reg.finished();
        const endedIds = new Set(endedList.map((f) => f.id));
        const liveFiltered = reg.list().filter((c) => !endedIds.has(c.id));
        const activeCount = liveFiltered.length;
        const running = liveFiltered.map((c) => ({
            id: c.id,
            name: c.name,
            status: c.status,
            childState: toChildState(c.status),
            activeCount,
            task: cut(c.task),
            elapsedMs: Math.max(0, now - c.startedAt),
            done: false,
            next: `Still running. It will report back automatically when finished — do not poll; use "steer" to redirect it or "stop" to cancel it.`,
          }));
        const ended = endedList.map((f) => {
          const err = extractChildError(f);
          const terminatedBy =
            !f.result.success && typeof f.terminatedBy === "string" && f.terminatedBy.trim().length > 0
              ? f.terminatedBy.trim()
              : undefined;
          return {
            id: f.id,
            name: f.name,
            status: f.status,
            childState: toChildState(f.status),
            activeCount,
            task: cut(f.task),
            elapsedMs: Math.max(0, f.finishedAt - f.startedAt),
            done: true,
            ...(err !== undefined ? { error: err } : {}),
            ...(terminatedBy !== undefined ? { terminatedBy } : {}),
            next:
              f.status === "stopped"
                ? `Finished (${f.status}). Its result is reported back automatically; do not steer, stop, or continue a stopped sub-agent.`
                : `Finished (${f.status}). Its result is reported back automatically; do not steer or stop it — use "continue" to follow up with its retained history instead of spawning a new duplicate worker.`,
          };
        });
        return [...running, ...ended];
      }
      case "steer": {
        if (args.id === undefined) return needsId("steer", reg);
        const child = reg.get(args.id);
        return child === undefined ? noSuchChild(reg, args.id) : steerOutcome(child.name, child.id, child.steer(args.message));
      }
      case "continue": {
        return yield* reg.continueChild(args.id, args.message, {
          ...(args.background !== undefined ? { background: args.background } : {}),
        });
      }
      case "stop": {
        if (args.id === undefined) return needsId("stop", reg);
        const child = reg.get(args.id);
        if (child === undefined) return noSuchChild(reg, args.id);
        child.stop(args.reason);
        return `Stop requested for ${child.name} (${child.id}); it ends at its next boundary and reports back automatically.`;
      }
      case "await":
        return yield* awaitOutcome(args.id, args.timeoutMs, reg);
    }
  });
