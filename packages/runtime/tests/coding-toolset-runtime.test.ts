import { describe, expect, it } from "bun:test";
import {
  BUILTIN_SHELL_PRESETS,
  resolveToolEffect,
  scopedShellToolFor,
  shellExecuteToolFor,
} from "@reactive-agents/tools";
import { builtinSelectionFor, isKnownBuiltinName } from "../src/builder/builtins-option.js";
import { computeExposedToolNames } from "../src/builder/contract-tool-set.js";
import { resolveShellRegistration } from "../src/builder/build-effect/tool-init-layer.js";
import { asBuilderState } from "../src/builder/withers/_state.js";
import { ReactiveAgents } from "../src/index.js";

describe("builtins: 'coding' runtime integration (Wave 3.3)", () => {
  const EXPECTED_CODING_TOOLS = [
    "file-edit",
    "file-read",
    "file-write",
    "grep",
    "list-directory",
    "shell-execute",
  ];

  it("recognizes 'coding' as a valid scalar builtins name", () => {
    expect(isKnownBuiltinName("coding")).toBe(true);
    expect(isKnownBuiltinName("CODING")).toBe(true);
  });

  it(".withTools({ builtins: 'coding' }) exposes all 6 coding tools without any new wither", () => {
    const builder = ReactiveAgents.create()
      .withProvider("test")
      .withTools({ builtins: "coding" });
    const state = asBuilderState(builder);
    expect(state._toolsOptions?.builtins).toEqual(["coding"]);
    expect(computeExposedToolNames(state._toolsOptions).sort()).toEqual(EXPECTED_CODING_TOOLS);

    const sel = builtinSelectionFor(state._toolsOptions);
    expect([...sel.names].sort()).toEqual(EXPECTED_CODING_TOOLS);
    expect(sel.shellPrograms).toEqual([...BUILTIN_SHELL_PRESETS.coding]);
    expect(sel.deprecations).toEqual([]);
  });

  it(".withTools({ builtins: 'coding' }) pairs cleanly with .withHarness({ verifyCommand: 'bun test' })", async () => {
    const agent = await ReactiveAgents.create()
      .withProvider("test")
      .withTools({ builtins: "coding" })
      .withHarness({ verifyCommand: "bun test" })
      .build();
    try {
      expect(agent).toBeDefined();
    } finally {
      await agent.dispose();
    }
  });

  it("registers a classified scoped shell-execute for builtins: 'coding'", () => {
    const sel = builtinSelectionFor({ builtins: "coding" });
    const reg = resolveShellRegistration(
      undefined,
      sel.shellPrograms,
      scopedShellToolFor,
      shellExecuteToolFor,
    );
    expect(reg).toBeDefined();
    expect(reg?.definition.name).toBe("shell-execute");
    expect(reg?.config?.gitReadOnly).toBe(true);
    expect(reg?.config?.inheritGitConfig).toBe(true);
    expect(reg?.config?.additionalCommands).toContain("git");
    expect(reg?.config?.additionalCommands).toContain("gh");
    expect(resolveToolEffect(reg!.definition, { command: "git status" })).toBe("read");
    expect(resolveToolEffect(reg!.definition, { command: "mkdir -p out" })).toBe("write");
    expect(resolveToolEffect(reg!.definition, { command: "bun test" })).toBe("unknown");
    expect(resolveToolEffect(reg!.definition, { command: "rm -rf ." })).toBe("destructive");
  });

  it("builtins: '*' and 'all' still exclude shell-execute", () => {
    for (const token of ["*", "all"] as const) {
      const state = asBuilderState(ReactiveAgents.create().withTools({ builtins: token }));
      const exposed = computeExposedToolNames(state._toolsOptions);
      expect(exposed).not.toContain("shell-execute");
      expect(builtinSelectionFor(state._toolsOptions).shellPrograms).toEqual([]);
    }
  });
});
