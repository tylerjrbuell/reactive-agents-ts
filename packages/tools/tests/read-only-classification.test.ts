import { describe, it, expect } from "bun:test";
import { Effect, Schema } from "effect";

import {
  builtinTools,
  metaToolDefinitions,
  shellExecuteTool,
  dockerExecuteTool,
  todoTool,
  requestUserInputTool,
  activateSkillTool,
  ragIngestTool,
  relateTool,
  scratchpadWriteTool,
  scratchpadReadTool,
  defineTool,
  isReadOnlyTool,
  readOnlyTools,
  toolEffect,
} from "../src/index.js";
import type { ToolDefinition } from "../src/types.js";

const ALL: ReadonlyArray<ToolDefinition> = [
  ...builtinTools.map((t) => t.definition),
  ...metaToolDefinitions,
  shellExecuteTool,
  dockerExecuteTool,
  todoTool,
  requestUserInputTool,
  activateSkillTool,
  ragIngestTool,
  scratchpadWriteTool,
  scratchpadReadTool,
];

const EXPECTED_READ_ONLY: Record<string, boolean> = {
  "web-search": true,
  "crypto-price": true,
  "http-get": true,
  "file-read": true,
  "list-directory": true,
  grep: true,
  "file-write": false,
  "file-edit": false,
  "code-execute": false,
  "shell-execute": false,
  "docker-execute": false,
  "context-status": true,
  "final-answer": true,
  brief: true,
  find: true,
  pulse: true,
  recall: true,
  relate: false,
  checkpoint: true,
  "discover-tools": true,
  todo: true,
  request_user_input: true,
  "activate-skill": true,
  "rag-ingest": false,
  "scratchpad-write": true,
  "scratchpad-read": true,
};

describe("built-in read-only classification", () => {
  it("covers every built-in exactly (no unclassified tool)", () => {
    expect(ALL.map((d) => d.name).sort()).toEqual(Object.keys(EXPECTED_READ_ONLY).sort());
  });

  for (const def of ALL) {
    it(`${def.name} => readOnly=${EXPECTED_READ_ONLY[def.name]}`, () => {
      expect(def.mutatesExternalState).toBeDefined();
      expect(isReadOnlyTool(def)).toBe(EXPECTED_READ_ONLY[def.name]);
    });
  }

  it("every built-in resolves to read or write, never unknown", () => {
    for (const def of ALL) {
      expect(toolEffect(def)).toBe(EXPECTED_READ_ONLY[def.name] ? "read" : "write");
    }
  });

  it("mutating tools set the flag true, never merely approval-gated", () => {
    for (const name of ["file-write", "file-edit", "code-execute", "shell-execute", "docker-execute"]) {
      expect(ALL.find((d) => d.name === name)?.mutatesExternalState).toBe(true);
    }
  });

  it("persistent-write tools (shared doc store, memory graph) are not read-only", () => {
    expect(ragIngestTool.mutatesExternalState).toBe(true);
    expect(isReadOnlyTool(ragIngestTool)).toBe(false);
    expect(isReadOnlyTool(relateTool)).toBe(false);
  });

  it("readOnlyTools filters to the read-only subset", () => {
    const names = readOnlyTools(ALL).map((d) => d.name);
    expect(names).toContain("file-read");
    expect(names).toContain("http-get");
    expect(names).not.toContain("file-write");
    expect(names).not.toContain("shell-execute");
  });
});

describe("fail-closed for unknown tools", () => {
  it("defineTool default is not read-only", () => {
    const t = defineTool({
      name: "user-tool",
      description: "x",
      input: Schema.Struct({}),
      handler: () => Effect.succeed("ok"),
    });
    expect(t.definition.mutatesExternalState).toBeUndefined();
    expect(isReadOnlyTool(t.definition)).toBe(false);
  });

  it("omitted flag is not read-only; approval overrides a false flag", () => {
    expect(isReadOnlyTool({ requiresApproval: false })).toBe(false);
    expect(isReadOnlyTool({ mutatesExternalState: false, requiresApproval: true })).toBe(false);
    expect(isReadOnlyTool({ mutatesExternalState: false, requiresApproval: false })).toBe(true);
  });
});

describe("MCP annotations read-only & toolEffect classification (fail-closed)", () => {
  it("positive: readOnlyHint:true classifies as read when !requiresApproval and not destructive/mutating", () => {
    const simple = { requiresApproval: false, annotations: { readOnlyHint: true } };
    expect(isReadOnlyTool(simple)).toBe(true);
    expect(toolEffect(simple)).toBe("read");

    const explicitNonDestructive = {
      requiresApproval: false,
      annotations: { readOnlyHint: true, destructiveHint: false },
    };
    expect(isReadOnlyTool(explicitNonDestructive)).toBe(true);
    expect(toolEffect(explicitNonDestructive)).toBe("read");
  });

  it("negative security: undefined annotations, readOnlyHint:false, destructiveHint:true, and contradictory hints never classify as read", () => {
    // Unannotated MCP tool (annotations: undefined, mutatesExternalState: undefined)
    const unannotated = { requiresApproval: false, annotations: undefined };
    expect(isReadOnlyTool(unannotated)).toBe(false);
    expect(toolEffect(unannotated)).toBe("unknown");

    // Explicit readOnlyHint: false
    const readOnlyFalse = { requiresApproval: false, annotations: { readOnlyHint: false } };
    expect(isReadOnlyTool(readOnlyFalse)).toBe(false);
    expect(toolEffect(readOnlyFalse)).toBe("unknown");

    // Explicit readOnlyHint: false overrides mutatesExternalState: false
    const readOnlyFalseOverridesMutates = {
      requiresApproval: false,
      mutatesExternalState: false,
      annotations: { readOnlyHint: false },
    };
    expect(isReadOnlyTool(readOnlyFalseOverridesMutates)).toBe(false);
    expect(toolEffect(readOnlyFalseOverridesMutates)).toBe("unknown");

    // destructiveHint: true -> destructive, never read
    const destructiveOnly = { requiresApproval: false, annotations: { destructiveHint: true } };
    expect(isReadOnlyTool(destructiveOnly)).toBe(false);
    expect(toolEffect(destructiveOnly)).toBe("destructive");

    // Contradictory { readOnlyHint: true, destructiveHint: true } -> destructive, never read
    const contradictory = {
      requiresApproval: false,
      annotations: { readOnlyHint: true, destructiveHint: true },
    };
    expect(isReadOnlyTool(contradictory)).toBe(false);
    expect(toolEffect(contradictory)).toBe("destructive");

    // destructive: true beats readOnlyHint: true
    const destructiveFlag = {
      requiresApproval: false,
      destructive: true,
      annotations: { readOnlyHint: true },
    };
    expect(isReadOnlyTool(destructiveFlag)).toBe(false);
    expect(toolEffect(destructiveFlag)).toBe("destructive");

    // mutatesExternalState: true beats readOnlyHint: true -> write, never read
    const mutatingConflict = {
      requiresApproval: false,
      mutatesExternalState: true,
      annotations: { readOnlyHint: true },
    };
    expect(isReadOnlyTool(mutatingConflict)).toBe(false);
    expect(toolEffect(mutatingConflict)).toBe("write");

    // requiresApproval: true blocks readOnlyHint: true -> unknown, never read
    const approvalGated = {
      requiresApproval: true,
      annotations: { readOnlyHint: true },
    };
    expect(isReadOnlyTool(approvalGated)).toBe(false);
    expect(toolEffect(approvalGated)).toBe("unknown");
  });
});
