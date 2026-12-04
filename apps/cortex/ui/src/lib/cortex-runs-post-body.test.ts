import { describe, it, expect } from "bun:test";
import { cortexRunsPostBody, parseDocuments } from "./cortex-runs-post-body.js";
import { defaultConfig, defaultShellOptions, hydrateAgentConfig } from "./types/agent-config.js";

describe("cortexRunsPostBody", () => {
  it("includes taskContext when non-empty", () => {
    const cfg = {
      ...defaultConfig(),
      taskContext: { project: "acme", environment: "staging" },
    };
    const body = cortexRunsPostBody("do the thing", cfg) as { prompt: string; taskContext?: Record<string, string> };
    expect(body.prompt).toBe("do the thing");
    expect(body.taskContext).toEqual({ project: "acme", environment: "staging" });
  });

  it("omits taskContext when empty", () => {
    const body = cortexRunsPostBody("x", defaultConfig()) as { taskContext?: unknown };
    expect(body.taskContext).toBeUndefined();
  });

  it("includes runtimeVerification and terminalTools only when enabled", () => {
    const off = cortexRunsPostBody("x", defaultConfig()) as {
      runtimeVerification?: boolean;
      terminalTools?: boolean;
    };
    expect(off.runtimeVerification).toBeUndefined();
    expect(off.terminalTools).toBeUndefined();

    const on = cortexRunsPostBody("x", {
      ...defaultConfig(),
      runtimeVerification: true,
      terminalTools: true,
    }) as { runtimeVerification?: boolean; terminalTools?: boolean };
    expect(on.runtimeVerification).toBe(true);
    expect(on.terminalTools).toBe(true);
  });

  it("includes auditRationale only when enabled", () => {
    const off = cortexRunsPostBody("x", defaultConfig()) as { auditRationale?: boolean };
    expect(off.auditRationale).toBeUndefined();

    const on = cortexRunsPostBody("x", { ...defaultConfig(), auditRationale: true }) as {
      auditRationale?: boolean;
    };
    expect(on.auditRationale).toBe(true);
  });

  it("includes additionalToolNames when non-empty", () => {
    const body = cortexRunsPostBody("x", {
      ...defaultConfig(),
      additionalToolNames: "  foo, bar  ",
    }) as { additionalToolNames?: string };
    expect(body.additionalToolNames).toBe("foo, bar");
  });

  it("omits additionalToolNames when blank", () => {
    const body = cortexRunsPostBody("x", defaultConfig()) as { additionalToolNames?: string };
    expect(body.additionalToolNames).toBeUndefined();
  });

  it("includes numCtx when positive, omits when 0", () => {
    const on = cortexRunsPostBody("x", { ...defaultConfig(), numCtx: 32768 }) as { numCtx?: number };
    expect(on.numCtx).toBe(32768);

    const off = cortexRunsPostBody("x", { ...defaultConfig(), numCtx: 0 }) as { numCtx?: number };
    expect(off.numCtx).toBeUndefined();
  });

  it("includes shell command fields only when shell is active and non-empty", () => {
    const off = cortexRunsPostBody("x", {
      ...defaultConfig(),
      terminalTools: false,
      terminalShellAdditionalCommands: "node",
      tools: ["web-search"],
    }) as { terminalShellAdditionalCommands?: string; terminalShellAllowedCommands?: string };
    expect(off.terminalShellAdditionalCommands).toBeUndefined();

    const on = cortexRunsPostBody("x", {
      ...defaultConfig(),
      terminalTools: true,
      terminalShellAdditionalCommands: "  bun  ",
      terminalShellAllowedCommands: "git",
    }) as { terminalShellAdditionalCommands?: string; terminalShellAllowedCommands?: string };
    expect(on.terminalShellAdditionalCommands).toBe("bun");
    expect(on.terminalShellAllowedCommands).toBe("git");
  });

  it("emits variables + variableValues when present", () => {
    const cfg = {
      ...defaultConfig(),
      prompt: "Do {{task}}",
      variables: [{ name: "task", type: "string" as const, required: true }],
    };
    const body = cortexRunsPostBody("Do {{task}}", cfg, { task: "research" });
    expect(body.variables).toEqual(cfg.variables);
    expect(body.variableValues).toEqual({ task: "research" });
  });

  it("omits variable fields when no variables", () => {
    const body = cortexRunsPostBody("hi", defaultConfig());
    expect("variables" in body).toBe(false);
    expect("variableValues" in body).toBe(false);
  });
});


describe("cortexRunsPostBody — durable execution", () => {
  it("sends durableRuns on by default and an explicit off when the person turned it off", () => {
    const on = cortexRunsPostBody("x", defaultConfig()) as { durableRuns?: unknown };
    expect(on.durableRuns).toEqual({ enabled: true });
    const off = cortexRunsPostBody("x", { ...defaultConfig(), durableRuns: { enabled: false } }) as { durableRuns?: unknown };
    expect(off.durableRuns).toEqual({ enabled: false });
  });
  it("hydrates a saved config with no durableRuns key as on, and keeps an explicit off", () => {
    expect(hydrateAgentConfig({}).durableRuns.enabled).toBe(true);
    expect(hydrateAgentConfig({ durableRuns: { enabled: false } }).durableRuns.enabled).toBe(false);
  });
  it("sends the approval gate as the framework's top-level approvalPolicy (tools + command rules)", () => {
    const cfg = {
      ...defaultConfig(),
      tools: ["file-read", "shell-execute"],
      durableRuns: { enabled: true },
      approvalPolicy: { mode: "detach" as const, tools: ["shell-execute"], commands: ["git push", "*"] },
    };
    const body = cortexRunsPostBody("x", cfg) as Record<string, unknown>;
    expect(body.durableRuns).toEqual({ enabled: true });
    // A rule that can match nothing (`*`) is not sent.
    expect(body.approvalPolicy).toEqual({ mode: "detach", tools: ["shell-execute"], commands: ["git push"] });
  });
  it("sends askBeforeRiskyTools only as the opt-out", () => {
    expect((cortexRunsPostBody("x", defaultConfig()) as Record<string, unknown>).askBeforeRiskyTools).toBeUndefined();
    expect((cortexRunsPostBody("x", { ...defaultConfig(), askBeforeRiskyTools: false }) as Record<string, unknown>).askBeforeRiskyTools).toBe(false);
  });
  it("omits approvalPolicy when nothing is gated", () => {
    expect((cortexRunsPostBody("x", defaultConfig()) as Record<string, unknown>).approvalPolicy).toBeUndefined();
  });
});

describe("cortexRunsPostBody — structured output", () => {
  it("omits outputSchema when blank", () => {
    const body = cortexRunsPostBody("x", defaultConfig()) as { outputSchema?: unknown };
    expect(body.outputSchema).toBeUndefined();
  });
  it("omits outputSchema when invalid JSON", () => {
    const body = cortexRunsPostBody("x", { ...defaultConfig(), outputSchema: "{ not json" }) as { outputSchema?: unknown };
    expect(body.outputSchema).toBeUndefined();
  });
  it("sends parsed outputSchema object when valid JSON", () => {
    const schema = '{"type":"object","properties":{"name":{"type":"string"}}}';
    const body = cortexRunsPostBody("x", { ...defaultConfig(), outputSchema: schema }) as { outputSchema?: { type?: string } };
    expect(body.outputSchema?.type).toBe("object");
  });
  it("sends the parse-fail mode with a valid schema, never without one", () => {
    const schema = '{"type":"object"}';
    type B = { outputSchemaOnParseFail?: string };
    expect((cortexRunsPostBody("x", { ...defaultConfig(), outputSchema: schema, outputSchemaOnParseFail: "throw" }) as B).outputSchemaOnParseFail).toBe("throw");
    expect((cortexRunsPostBody("x", { ...defaultConfig(), outputSchema: schema }) as B).outputSchemaOnParseFail).toBe("degrade");
    expect((cortexRunsPostBody("x", { ...defaultConfig(), outputSchemaOnParseFail: "throw" }) as B).outputSchemaOnParseFail).toBeUndefined();
  });
  it("accepts a stored (already parsed) schema from a hydrated session config", () => {
    const cfg = hydrateAgentConfig({ outputSchema: { type: "object" }, outputSchemaOnParseFail: "throw" });
    const body = cortexRunsPostBody("x", cfg) as { outputSchema?: { type?: string }; outputSchemaOnParseFail?: string };
    expect(body.outputSchema).toEqual({ type: "object" });
    expect(body.outputSchemaOnParseFail).toBe("throw");
  });
  it("hydrate turns stored JSON objects back into panel text (no .trim() crash on a saved session)", () => {
    const cfg = hydrateAgentConfig({ outputSchema: { type: "object" }, harness: { toolIndex: true }, documents: [{ source: "a" }] });
    expect(JSON.parse(cfg.outputSchema)).toEqual({ type: "object" });
    expect(JSON.parse(cfg.harness)).toEqual({ toolIndex: true });
    const body = cortexRunsPostBody("x", cfg) as { harness?: unknown; documents?: unknown };
    expect(body.harness).toEqual({ toolIndex: true });
    expect(body.documents).toEqual([{ source: "a" }]);
  });
  it("hydrate keeps only a known parse-fail mode", () => {
    expect(hydrateAgentConfig({ outputSchemaOnParseFail: "explode" }).outputSchemaOnParseFail).toBe("degrade");
    expect(hydrateAgentConfig({}).outputSchemaOnParseFail).toBe("degrade");
  });
});

describe("cortexRunsPostBody — budget + grounding (Phase C)", () => {
  it("omits budget/grounding by default", () => {
    const body = cortexRunsPostBody("x", defaultConfig()) as { budget?: unknown; grounding?: unknown };
    expect(body.budget).toBeUndefined();
    expect(body.grounding).toBeUndefined();
  });
  it("sends budget when a cap is set", () => {
    const body = cortexRunsPostBody("x", { ...defaultConfig(), budget: { tokenLimit: 5000, costLimit: 0 } }) as { budget?: { tokenLimit?: number; costLimit?: number } };
    expect(body.budget?.tokenLimit).toBe(5000);
    expect(body.budget?.costLimit).toBeUndefined();
  });
  it("sends grounding when not off", () => {
    const body = cortexRunsPostBody("x", { ...defaultConfig(), grounding: { mode: "block" } }) as { grounding?: { mode?: string } };
    expect(body.grounding?.mode).toBe("block");
  });
});

describe("cortexRunsPostBody — fabricationGuard + skills.activate", () => {
  it("omits fabricationGuard when left at default", () => {
    const body = cortexRunsPostBody("x", defaultConfig()) as { fabricationGuard?: unknown };
    expect(body.fabricationGuard).toBeUndefined();
  });
  it("sends fabricationGuard as a bare mode string when overridden", () => {
    const body = cortexRunsPostBody("x", { ...defaultConfig(), fabricationGuard: { mode: "warn" } }) as { fabricationGuard?: string };
    expect(body.fabricationGuard).toBe("warn");
  });
  it("sends skills.activate when set, omits when empty", () => {
    const withActivate = cortexRunsPostBody("x", {
      ...defaultConfig(),
      skills: { paths: ["./skills"], activate: ["forced-skill"] },
    }) as { skills?: { paths?: string[]; activate?: string[] } };
    expect(withActivate.skills?.activate).toEqual(["forced-skill"]);

    const withoutActivate = cortexRunsPostBody("x", {
      ...defaultConfig(),
      skills: { paths: ["./skills"] },
    }) as { skills?: { paths?: string[]; activate?: string[] } };
    expect(withoutActivate.skills?.activate).toBeUndefined();
  });
  it("pins alone or global turn skills on (an activate-only config used to be dropped)", () => {
    const pinsOnly = cortexRunsPostBody("x", { ...defaultConfig(), skills: { paths: [], activate: ["release-notes"] } }) as { skills?: unknown };
    expect(pinsOnly.skills).toEqual({ paths: [], activate: ["release-notes"] });
    const global = cortexRunsPostBody("x", { ...defaultConfig(), skills: { paths: [], global: true } }) as { skills?: unknown };
    expect(global.skills).toEqual({ paths: [], global: true });
    expect((cortexRunsPostBody("x", defaultConfig()) as { skills?: unknown }).skills).toBeUndefined();
  });
  it("workspace: false alone turns skills on and is sent; the default sends nothing", () => {
    const off = cortexRunsPostBody("x", { ...defaultConfig(), skills: { paths: [], workspace: false } }) as { skills?: unknown };
    expect(off.skills).toEqual({ paths: [], workspace: false });
  });
});

describe("metaTools toggle reaches the server", () => {
  it("a disabled config is sent explicitly (absence means 'on' server-side)", () => {
    const body = cortexRunsPostBody("hi", defaultConfig());
    expect(body.metaTools).toEqual(expect.objectContaining({ enabled: false }));
  });

  it("parseDocuments accepts a JSON string or an already-parsed array", () => {
    const docs = [{ source: "/tmp/a.md" }];
    expect(parseDocuments(JSON.stringify(docs))).toEqual(docs);
    expect(parseDocuments(docs)).toEqual(docs);
    expect(parseDocuments([])).toEqual([]);
    expect(parseDocuments("")).toEqual([]);
    expect(parseDocuments("not json")).toEqual([]);
    expect(parseDocuments(undefined)).toEqual([]);
  });

  it("sends documents from the textarea string and omits when empty", () => {
    const docs = [{ source: "/tmp/a.md" }];
    const on = cortexRunsPostBody("x", { ...defaultConfig(), documents: JSON.stringify(docs) }) as { documents?: unknown };
    expect(on.documents).toEqual(docs);
    const off = cortexRunsPostBody("x", defaultConfig()) as { documents?: unknown };
    expect(off.documents).toBeUndefined();
  });
});

describe("builder controls round-trip (panel → body → stored config → panel)", () => {
  const panel = {
    ...defaultConfig(),
    terminalTools: true,
    workspace: "/home/me/project",
    terminalShellOptions: { cwd: "src", allowUnsafeCwd: true, timeoutMs: 9000, maxOutputChars: 800, commandAccess: ["github"], sandbox: "docker" as const },
    guardrails: { ...defaultConfig().guardrails, enabled: true, pii: false, customBlocklist: ["secret"] },
    durableRuns: { enabled: true },
    approvalPolicy: { mode: "block" as const, tools: ["file-write"], commands: ["git commit"] },
    rawConfig: { profile: "lean", tools: { builtins: ["research"], maxCallsPerTool: { "web-search": 3 }, riskLevels: { "file-read": "low" } }, requiredTools: { tools: ["web-search"] } },
  };

  it("sends every new field in the server's shape", () => {
    const b = cortexRunsPostBody("x", panel) as Record<string, unknown>;
    expect(b.workspace).toBe("/home/me/project");
    expect(b.terminalShellOptions).toEqual({ cwd: "src", allowUnsafeCwd: true, timeoutMs: 9000, maxOutputChars: 800, commandAccess: ["github"], sandbox: "docker" });
    expect((b.guardrails as Record<string, unknown>).pii).toBe(false);
    expect((b.guardrails as Record<string, unknown>).customBlocklist).toEqual(["secret"]);
    expect(b.durableRuns).toEqual({ enabled: true });
    expect(b.approvalPolicy).toEqual({ mode: "block", tools: ["file-write"], commands: ["git commit"] });
    expect(b.rawConfig).toEqual(panel.rawConfig);
  });

  it("omits default shell options and an empty workspace", () => {
    const b = cortexRunsPostBody("x", { ...defaultConfig(), terminalTools: true }) as Record<string, unknown>;
    expect(b.terminalShellOptions).toBeUndefined();
    expect(b.workspace).toBeUndefined();
  });

  it("hydrates the stored (server) shape back into the panel shape", () => {
    const { prompt: _p, ...stored } = cortexRunsPostBody("x", panel) as Record<string, unknown>;
    const back = hydrateAgentConfig(stored);
    expect(back.workspace).toBe(panel.workspace);
    expect(back.terminalShellOptions).toEqual(panel.terminalShellOptions);
    expect(back.durableRuns).toEqual(panel.durableRuns);
    expect(back.approvalPolicy).toEqual(panel.approvalPolicy);
    expect(back.guardrails.pii).toBe(false);
    expect(back.guardrails.customBlocklist).toEqual(["secret"]);
    expect(back.rawConfig).toEqual(panel.rawConfig);
    // Partial stored shell options merge over the defaults.
    expect(hydrateAgentConfig({ terminalShellOptions: { sandbox: "docker" } }).terminalShellOptions).toEqual({ ...defaultShellOptions(), sandbox: "docker" });
  });
});

describe("cortexRunsPostBody — judgment", () => {
  it("omits judgment while off (the default)", () => {
    expect((cortexRunsPostBody("x", defaultConfig()) as { judgment?: unknown }).judgment).toBeUndefined();
  });
  it("sends the set fields while on", () => {
    const body = cortexRunsPostBody("x", { ...defaultConfig(), judgment: { enabled: true, backend: "ollama", model: "nimble", keepAlive: "5m" } }) as {
      judgment?: unknown;
    };
    expect(body.judgment).toEqual({ enabled: true, backend: "ollama", model: "nimble", keepAlive: "5m" });
  });
});
