// Run: bun run repo test packages/reasoning/src/kernel/capabilities/act/approval-explicit-allow-lift.test.ts
//
// Wave 3.4 posture matrix through the kernel approval gate. The runtime folds a
// tool's static `requiresApproval` flag into `policy.tools`; the gate must treat
// that membership as definition-driven so an EXPLICIT posture allow lifts it,
// while explicit caller gates (`requireFor`, shell `commands`) are never lifted.
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import {
  fileEditTool,
  fileWriteTool,
  makeToolPolicyGateLayer,
  resolvePosturePolicyConfig,
  shellExecuteTool,
  type ApprovalPosture,
  type PosturePolicyOptions,
  type ToolDefinition,
} from "@reactive-agents/tools";
import { decideCallApproval } from "./approval-gate.js";
import type { ApprovalGateConfig } from "../decide/tool-gating.js";
import type { ToolServiceInstance } from "../../state/kernel-state.js";

const stubs: Record<string, ToolDefinition> = {
  "file-edit": { ...fileEditTool, requiresApproval: true },
  "file-write": { ...fileWriteTool, requiresApproval: true },
  "shell-execute": shellExecuteTool,
  "external-write": {
    ...fileWriteTool,
    name: "external-write",
    requiresApproval: true,
    mutatesExternalState: true,
    effectOf: undefined,
  },
};

const toolService = (defs: Record<string, ToolDefinition>): Option.Option<ToolServiceInstance> =>
  Option.some({
    execute: () => Effect.succeed({ success: true, result: "ok" }),
    getTool: (name: string) => {
      const def = defs[name];
      return def === undefined ? Effect.fail(new Error("unknown")) : Effect.succeed({ ...def, parameters: [...def.parameters] });
    },
    listTools: () => Effect.succeed([]),
  });

/** Runtime fold: every definition-flagged tool lands in `policy.tools`. */
const foldedPolicy = (over: Partial<ApprovalGateConfig> = {}): ApprovalGateConfig => ({
  tools: new Set(
    Object.entries(stubs)
      .filter(([, d]) => d.requiresApproval === true)
      .map(([n]) => n),
  ),
  ...over,
});

const verdict = (
  posture: ApprovalPosture | undefined,
  name: string,
  args: Record<string, unknown>,
  options: PosturePolicyOptions = {},
  policy: ApprovalGateConfig = foldedPolicy(),
  defs: Record<string, ToolDefinition> = stubs,
) => {
  const eff = decideCallApproval(name, args, policy, { iteration: 0, toolService: toolService(defs) });
  const run =
    posture === undefined
      ? eff
      : eff.pipe(Effect.provide(makeToolPolicyGateLayer(resolvePosturePolicyConfig(posture, options))));
  return Effect.runPromise(run).then((v) => v.action);
};

describe("explicit posture allow lifts the static requiresApproval flag", () => {
  it("edits-only: file-edit and file-write allow; shell and external write still ask", async () => {
    expect(await verdict("edits-only", "file-edit", { path: "a.ts" })).toBe("allow");
    expect(await verdict("edits-only", "file-write", { path: "a.ts", content: "x" })).toBe("allow");
    expect(await verdict("edits-only", "shell-execute", { command: "mkdir foo" })).toBe("require-approval");
    expect(await verdict("edits-only", "external-write", {})).toBe("require-approval");
  });

  it("auto (workspace writes): file edits and read/write shell allow; destructive/unknown ask, not deny", async () => {
    const o = { allowWorkspaceWrites: true };
    expect(await verdict("auto", "file-edit", { path: "a.ts" }, o)).toBe("allow");
    expect(await verdict("auto", "file-write", { path: "a.ts", content: "x" }, o)).toBe("allow");
    expect(await verdict("auto", "shell-execute", { command: "ls" }, o)).toBe("allow");
    expect(await verdict("auto", "shell-execute", { command: "mkdir foo" }, o)).toBe("allow");
    expect(await verdict("auto", "shell-execute", { command: "rm -rf foo" }, o)).toBe("require-approval");
    expect(await verdict("auto", "shell-execute", { command: "bun run x.ts" }, o)).toBe("require-approval");
  });

  it("read-only: read shell allows; writes deny", async () => {
    expect(await verdict("read-only", "shell-execute", { command: "git status" })).toBe("allow");
    expect(await verdict("read-only", "file-write", { path: "a.ts", content: "x" })).toBe("deny");
    expect(await verdict("read-only", "shell-execute", { command: "rm x" })).toBe("deny");
  });

  it("no ToolPolicyGate: a definition-flagged tool still requires approval", async () => {
    expect(await verdict(undefined, "file-edit", { path: "a.ts" })).toBe("require-approval");
  });

  it("explicit requireFor on a flagged tool is never lifted by an explicit allow", async () => {
    const policy = foldedPolicy({ requireFor: ({ toolName }) => toolName === "file-edit" });
    expect(await verdict("edits-only", "file-edit", { path: "a.ts" }, {}, policy)).toBe("require-approval");
  });

  it("shell `commands` rules stay explicit and are never lifted", async () => {
    const policy = foldedPolicy({ commands: ["mkdir"] });
    expect(await verdict("auto", "shell-execute", { command: "mkdir foo" }, {}, policy)).toBe("require-approval");
  });
});
