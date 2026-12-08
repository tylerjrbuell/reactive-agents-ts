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
import { childAgentsSlot, type ChildAgents, type FinishedChild } from "../../child-agents.js";
import type { SteeringReceipt } from "../../engine/steering-queue.js";

const TASK_CHARS = 120;

const cut = (task: string): string => (task.length > TASK_CHARS ? `${task.slice(0, TASK_CHARS - 1)}…` : task);

const liveIds = (reg: ChildAgents): string =>
  reg.list().length === 0 ? "none" : reg.list().map((c) => c.id).join(", ");

/** What a blocking spawn returns for the child: the result without the `childId` carrier. */
const asBlockingResult = (f: FinishedChild): SubAgentResult => {
  const { childId: _carrier, ...rest } = f.result;
  return rest;
};

const steerOutcome = (name: string, id: string, receipt: SteeringReceipt): string => {
  if (receipt.accepted) return `Steering message queued for ${name} (${id}); it reads it at its next iteration.`;
  const why = {
    empty: "the message is empty",
    "too-long": "the message is too long",
    "queue-full": "its steering queue is full; wait for it to read what is queued",
    "no-live-run": "it has already ended",
  }[receipt.reason];
  return `Not delivered to ${name} (${id}): ${why}.`;
};

const noSuchChild = (reg: ChildAgents, id: string): string => {
  const ended = reg.finished().find((f) => f.id === id);
  return ended !== undefined
    ? `Sub-agent ${id} (${ended.name}) already ended (${ended.status}); use await with this id to read its result.`
    : `No such sub-agent of this run: ${id}. Live sub-agents: ${liveIds(reg)}.`;
};

const needsId = (action: "steer" | "stop", reg: ChildAgents): string =>
  `manage-agents ${action} needs an id. Live sub-agents: ${liveIds(reg)}.`;

const awaitOutcome = (id: string | undefined, timeoutMs: number, reg: ChildAgents) =>
  Effect.map(reg.awaitBackground(id, timeoutMs), (awaited): unknown => {
    if (awaited === undefined) {
      const live = id !== undefined ? reg.get(id) : undefined;
      return live !== undefined
        ? `Sub-agent ${id} (${live.name}) was not started in the background, so there is no result to await. Steer or stop it instead.`
        : `No such background sub-agent of this run: ${id ?? ""}. Live sub-agents: ${liveIds(reg)}.`;
    }
    const running = awaited.running.map((c) => ({ id: c.id, name: c.name, status: "running" as const }));
    const results = awaited.finished.map(asBlockingResult);
    if (id !== undefined) {
      return results[0] !== undefined ? results[0] : { status: "running", running };
    }
    if (results.length === 0 && running.length === 0) return "There are no background sub-agents to await.";
    return {
      results,
      summary: {
        total: results.length,
        succeeded: results.filter((r) => r.success).length,
        failed: results.filter((r) => !r.success).length,
      },
      ...(running.length > 0 ? { running } : {}),
    };
  });

/** The `manage-agents` handler: acts on the calling run's own children. */
export const manageAgentsHandler: ManageAgentsHandler = (args: ManageAgentsArgs) =>
  Effect.gen(function* () {
    const reg = yield* getRunSlot(childAgentsSlot);
    switch (args.action) {
      case "list": {
        const now = Date.now();
        const running = reg.list().map((c) => ({
          id: c.id,
          name: c.name,
          status: c.status,
          task: cut(c.task),
          elapsedMs: now - c.startedAt,
          done: false,
        }));
        const ended = reg.finished().map((f) => ({
          id: f.id,
          name: f.name,
          status: f.status,
          task: cut(f.task),
          elapsedMs: f.finishedAt - f.startedAt,
          done: true,
        }));
        return [...running, ...ended];
      }
      case "steer": {
        if (args.id === undefined) return needsId("steer", reg);
        const child = reg.get(args.id);
        return child === undefined ? noSuchChild(reg, args.id) : steerOutcome(child.name, child.id, child.steer(args.message));
      }
      case "stop": {
        if (args.id === undefined) return needsId("stop", reg);
        const child = reg.get(args.id);
        if (child === undefined) return noSuchChild(reg, args.id);
        child.stop(args.reason);
        return `Stop requested for ${child.name} (${child.id}); it ends at its next boundary. Use await to read its result.`;
      }
      case "await":
        return yield* awaitOutcome(args.id, args.timeoutMs, reg);
    }
  });
