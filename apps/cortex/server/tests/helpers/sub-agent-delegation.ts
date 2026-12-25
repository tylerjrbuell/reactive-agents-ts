/**
 * A scripted agent whose model hands work to sub-agents that need approval, and how to find the
 * request they wait on. Shared by the sub-agent approval suites (chat, desk run, bots, channels).
 */
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { durableApprovals, type PendingApprovalRow } from "../../services/durable-approvals.js";

// A sub-agent inherits the scenario and a clipped copy of the parent's task: the long lead keeps
// the root's trigger word out of that copy, so each scripted turn is taken by one agent only.
export const ROOT_PROMPT = `${"prime the delegation run with a long preamble. ".repeat(6)} ROOT_TRIGGER: begin.`;

export interface Delegation {
  readonly config: Record<string, unknown>;
  readonly fileOf: (name: string) => string;
}

/**
 * An agent config (durable runs on, everything under `root`) whose scripted model hands one file to
 * create to one sub-agent per name. `gated` are the tools that need approval: with `spawn-agent` in
 * it the parent's own call pauses durably first, and the sub-agent asks in the resumed run.
 */
export function delegationIn(
  root: string,
  tag: string,
  names: readonly string[],
  opts: {
    readonly tool?: "file-write" | "shell-execute";
    readonly gated?: readonly string[];
    /** The sub-agent's shell command for its file (default `touch <file>`). */
    readonly command?: (file: string) => string;
  } = {},
): Delegation {
  const tool = opts.tool ?? "file-write";
  const workspace = mkdtempSync(join(root, `ws-${tag}-`));
  const fileOf = (name: string): string => join(workspace, `${name}.txt`);
  const spawn = (name: string) => ({ name: "spawn-agent", args: { task: `WORK_${name} create the file`, name } });
  const create = (name: string) =>
    tool === "file-write" ? { path: fileOf(name), content: "hi" } : { command: (opts.command ?? ((file: string) => `touch ${file}`))(fileOf(name)) };
  return {
    fileOf,
    config: {
      provider: "test",
      strategy: "reactive",
      maxIterations: 6,
      toolPosture: "explicit",
      tools: ["spawn-agent", tool],
      dynamicSubAgents: { enabled: true, maxIterations: 3 },
      workspace,
      durableRuns: { enabled: true, dir: join(root, `durable-${tag}`) },
      approvalPolicy: { mode: "detach", tools: [...(opts.gated ?? [tool])] },
      testScenario: [
        { match: "ROOT_TRIGGER", ...(names.length === 1 ? { toolCall: spawn(names[0]!) } : { toolCalls: names.map(spawn) }) },
        ...names.map((name) => ({ match: `WORK_${name}`, toolCall: { name: tool, args: create(name) } })),
        { text: "All done." },
      ],
    },
  };
}

/** Poll `read` until it returns a value; fails after `ms`. */
export async function until<T>(read: () => Promise<T | undefined> | T | undefined, what: string, ms = 10_000): Promise<T> {
  for (let waited = 0; waited < ms; waited += 25) {
    const got = await read();
    if (got !== undefined) return got;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const rowWhere = (pick: (r: PendingApprovalRow) => boolean) => async (): Promise<PendingApprovalRow | undefined> =>
  (await durableApprovals.listPending()).find(pick);

export const subAgentRow = (name: string): Promise<PendingApprovalRow> => until(rowWhere((r) => r.subAgent === name), `${name}'s approval`);
