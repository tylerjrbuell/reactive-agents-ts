import { describe, expect, test } from "bun:test";
import { resolveToolEffect } from "../src/read-only.js";
import {
  BUILTIN_TOOLSET_ALIASES,
  DEFAULT_ALLOWED_COMMANDS,
  OPT_IN_COMMANDS,
  isBuiltinToolsetAlias,
  resolveBuiltinSelection,
} from "../src/skills/builtin.js";
import {
  BUILTIN_SHELL_PRESETS,
  scopedShellConfig,
  scopedShellToolFor,
} from "../src/skills/scoped-shell.js";

describe("builtins: 'coding' toolset preset (Wave 3.3)", () => {
  const EXPECTED_CODING_TOOLS = [
    "file-edit",
    "file-read",
    "file-write",
    "grep",
    "list-directory",
    "shell-execute",
  ];

  test("coding is a registered alias expanding to the 6 coding tools", () => {
    expect(isBuiltinToolsetAlias("coding")).toBe(true);
    expect(isBuiltinToolsetAlias("CODING")).toBe(true);
    expect([...BUILTIN_TOOLSET_ALIASES.coding].sort()).toEqual(EXPECTED_CODING_TOOLS);
  });

  test("resolveBuiltinSelection(['coding']) returns all 6 tools and classified shell programs", () => {
    const sel = resolveBuiltinSelection(["coding"]);
    expect([...sel.names].sort()).toEqual(EXPECTED_CODING_TOOLS);
    expect(sel.deprecations).toEqual([]);
    expect(sel.shellPrograms).toContain("git");
    expect(sel.shellPrograms).toContain("gh");
    for (const cmd of DEFAULT_ALLOWED_COMMANDS) {
      expect(sel.shellPrograms).toContain(cmd);
    }
    // Code runners stay opt-in — never silently granted by the coding preset.
    for (const runner of OPT_IN_COMMANDS) {
      expect(sel.shellPrograms).not.toContain(runner);
    }
  });

  test("scopedShellConfig(BUILTIN_SHELL_PRESETS.coding) enforces gitReadOnly and workspace allowlist", () => {
    const cfg = scopedShellConfig(BUILTIN_SHELL_PRESETS.coding);
    expect(cfg.allowedCommands).toEqual([]);
    expect(cfg.additionalCommands).toContain("git");
    expect(cfg.additionalCommands).toContain("gh");
    expect(cfg.gitReadOnly).toBe(true);
    expect(cfg.inheritGitConfig).toBe(true);
  });

  test("scopedShellToolFor(BUILTIN_SHELL_PRESETS.coding) classifies commands via effectOf", () => {
    const def = scopedShellToolFor(BUILTIN_SHELL_PRESETS.coding);
    expect(def.name).toBe("shell-execute");
    expect(typeof def.effectOf).toBe("function");

    // Read commands
    expect(resolveToolEffect(def, { command: "ls -la" })).toBe("read");
    expect(resolveToolEffect(def, { command: "git status" })).toBe("read");
    expect(resolveToolEffect(def, { command: "gh pr list" })).toBe("read");

    // Workspace-local write commands
    expect(resolveToolEffect(def, { command: "mkdir -p out" })).toBe("write");
    expect(resolveToolEffect(def, { command: "cp a.ts b.ts" })).toBe("write");

    // Code runners stay approval-gated ("unknown") unless explicitly trusted
    expect(resolveToolEffect(def, { command: "bun test" })).toBe("unknown");
    expect(resolveToolEffect(def, { command: "node script.js" })).toBe("unknown");
    expect(resolveToolEffect(def, { command: "npm run build" })).toBe("unknown");
    expect(resolveToolEffect(def, { command: "python3 app.py" })).toBe("unknown");

    // Destructive commands
    expect(resolveToolEffect(def, { command: "rm -rf ." })).toBe("destructive");
    expect(resolveToolEffect(def, { command: "git push --force origin main" })).toBe("destructive");
  });

  test("trustedCommands lifts explicit code runner commands to write without lifting destructive ones", () => {
    const def = scopedShellToolFor(BUILTIN_SHELL_PRESETS.coding, {
      trustedCommands: ["bun test"],
    });
    expect(resolveToolEffect(def, { command: "bun test" })).toBe("write");
    expect(resolveToolEffect(def, { command: "bun run evil" })).toBe("unknown");
    expect(resolveToolEffect(def, { command: "rm -rf ." })).toBe("destructive");
  });

  test("'*' and 'all' STILL exclude shell-execute (Skills Spec §12.2 / §12.8 invariant)", () => {
    for (const token of ["*", "all", "ALL"]) {
      const sel = resolveBuiltinSelection([token]);
      expect(sel.names.has("shell-execute")).toBe(false);
      expect(sel.shellPrograms).toEqual([]);
    }
  });
});
