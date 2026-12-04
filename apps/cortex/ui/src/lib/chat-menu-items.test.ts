import { describe, expect, test } from "bun:test";
import { commandMenuItems, inlineMenuItems, pickerItems, type CommandMenuContext, type InlineMenuContext, type PickerContext } from "./chat-menu-items.js";
import { parseSlash, resolveCommand } from "./chat-commands.js";
import { EMPTY_CATALOG } from "./chat-quickbar-data.js";

type Patch = Record<string, unknown>;

function picker(input: string, over: Partial<PickerContext> = {}): { ctx: PickerContext; calls: string[] } {
  const calls: string[] = [];
  const slash = parseSlash(input);
  const ctx: PickerContext = {
    slash,
    command: slash ? resolveCommand(slash) : undefined,
    cfg: {},
    provider: "ollama",
    model: "qwen3:14b",
    models: [{ value: "qwen3:14b", label: "qwen3:14b", thinking: true }],
    providers: ["anthropic", "ollama"],
    thinkingChoice: "auto",
    modelThinking: null,
    strategy: "reactive",
    workspace: "",
    shell: "off",
    toolNames: [],
    catalog: EMPTY_CATALOG,
    skills: [],
    pinned: [],
    docs: [],
    apply: (what) => void calls.push(`apply:${what}`),
    setProvider: (p) => void calls.push(`provider:${p}`),
    toggle: (what, patch) => void calls.push(`toggle:${what}:${JSON.stringify(patch())}`),
    swapDraft: (next) => void calls.push(`draft:${next}`),
    browseWorkspace: () => void calls.push("browse"),
    info: (title) => void calls.push(`info:${title}`),
    ...over,
  };
  return { ctx, calls };
}

describe("/approvals rows", () => {
  const catalog = { ...EMPTY_CATALOG, shellPresets: { git: ["git", "gh"] }, approvalRequired: ["file-write", "shell-execute"] };
  const withApply = (input: string, cfg: Patch, toolNames: string[]) => {
    const patches: Patch[] = [];
    const p = picker(input, { cfg, toolNames, catalog, apply: (_w, patch) => void patches.push(patch) });
    return { rows: pickerItems(p.ctx), calls: p.calls, patches };
  };

  test("add <command> writes a normalized rule to the top-level approvalPolicy (replacing a legacy gate)", () => {
    const { rows, patches } = withApply("/approvals add git   commit", { durableRuns: { enabled: true, approvalTools: ["web-search"] } }, ["git"]);
    expect(rows.map((r) => r.label)).toEqual(["Ask before git commit"]);
    void rows[0]!.run();
    expect(patches).toEqual([{ approvalPolicy: { mode: "detach", tools: ["web-search"], commands: ["git commit"] } }]);
  });

  test("a bare * is refused as a rule", () => {
    const { rows } = withApply("/approvals add *", {}, ["git"]);
    expect(rows[0]!.label).toBe('"*" matches nothing');
  });

  test("lists mode, tools (git pick as shell-execute), rules, add and off; locks auto-gated tools", () => {
    const cfg = { approvalPolicy: { mode: "detach", tools: [], commands: ["git push"] } };
    const { rows, calls } = withApply("/approvals ", cfg, ["file-write", "git"]);
    expect(rows.map((r) => r.key)).toEqual(["mode:detach", "mode:block", "tool:file-write", "tool:shell-execute", "rule:git push", "add", "off"]);
    expect(rows.find((r) => r.key === "tool:file-write")).toMatchObject({ active: true, hint: "always asks" });
    expect(rows.find((r) => r.key === "tool:shell-execute")).toMatchObject({ active: false, hint: "tool" });
    void rows.find((r) => r.key === "rule:git push")!.run();
    expect(calls.at(-1)).toBe(`toggle:Remove rule git push:${JSON.stringify({ approvalPolicy: { mode: "detach", tools: [], commands: [] } })}`);
  });
});

describe("/directories picker", () => {
  test("lists the granted roots with their access and opens the dialog from every row", () => {
    const calls: string[] = [];
    const cfg = { additionalRoots: [{ path: "~/docs" }, { path: "/data", access: "read-write" }] };
    const { ctx } = picker("/directories ", { cfg, browseDirectories: () => void calls.push("dialog") });
    const rows = pickerItems(ctx);
    expect(rows.map((r) => r.label)).toEqual(["~/docs", "/data", "Add or change extra directories…"]);
    expect(rows.map((r) => r.hint)).toEqual(["Read only", "Read and write", undefined]);
    void rows[0]!.run();
    void rows[2]!.run();
    expect(calls).toEqual(["dialog", "dialog"]);
  });

  test("a chat bound to a saved agent says whose list it is and only offers to view it", () => {
    const { ctx } = picker("/directories ", { cfg: { additionalRoots: [{ path: "/data" }], boundAgent: { agentId: "a1", name: "Telegram" } } });
    const rows = pickerItems(ctx);
    expect(rows.at(-1)).toMatchObject({ label: "View extra directories…", detail: "1 extra directory, set by Telegram" });
  });

  test("with none granted there is one row to add", () => {
    expect(pickerItems(picker("/directories ").ctx).map((r) => r.label)).toEqual(["Add or change extra directories…"]);
  });
});

describe("/durable panel", () => {
  test("On and Off rows PATCH the same durableRuns shape the Builder writes; the current state is marked", () => {
    const patches: Patch[] = [];
    const p = picker("/durable ", { cfg: { durableRuns: { enabled: true, checkpointEvery: 2 } }, apply: (_w, patch) => void patches.push(patch) });
    const rows = pickerItems(p.ctx);
    expect(rows.map((r) => [r.key, r.active])).toEqual([["on", true], ["off", false]]);
    void rows[1]!.run();
    expect(patches).toEqual([{ durableRuns: { enabled: false, checkpointEvery: 2 } }]);
    const empty = pickerItems(picker("/durable ", { cfg: {}, apply: (_w, patch) => void patches.push(patch) }).ctx);
    expect(empty.map((r) => [r.key, r.active])).toEqual([["on", true], ["off", false]]); // default is On
    void empty[1]!.run();
    expect(patches[1]).toEqual({ durableRuns: { enabled: false } }); // Off is written explicitly
  });

  test("the On row says what it does", () => {
    const on = pickerItems(picker("/durable ", { cfg: {} }).ctx)[0]!;
    expect(on.detail).toContain("Continue");
  });
});

describe("/agent panel", () => {
  test("On and Off rows PATCH agentControl; the current state is marked", () => {
    const patches: Patch[] = [];
    const p = picker("/agent ", { cfg: { agentControl: true }, apply: (_w, patch) => void patches.push(patch) });
    const rows = pickerItems(p.ctx);
    expect(rows.slice(0, 2).map((r) => [r.key, r.active])).toEqual([["on", true], ["off", false]]);
    void rows[1]!.run();
    expect(patches).toEqual([{ agentControl: false }]);
  });

  test("with control off only On / Off show: no capability switch is reachable", () => {
    const rows = pickerItems(picker("/agent ", { cfg: {} }).ctx);
    expect(rows.map((r) => r.key)).toEqual(["on", "off"]);
  });

  test("with control on, each capability group is a 'Let the agent change' switch, off by default", () => {
    const rows = pickerItems(picker("/agent ", { cfg: { agentControl: true } }).ctx);
    const groups = rows.filter((r) => r.key.startsWith("group:"));
    expect(groups.map((r) => r.key)).toEqual(["group:tools", "group:limits", "group:memory", "group:prompt", "group:approvals", "group:workspace", "group:conversation"]);
    expect(groups.every((r) => r.active === false && r.label.startsWith("Let the agent change: "))).toBe(true);
    expect(rows.some((r) => r.key.startsWith("auto:"))).toBe(false); // auto-apply is offered only for an enabled group
  });

  test("ticking a group patches agentControlGroups; an enabled group offers 'stricter changes automatically'", () => {
    const first = picker("/agent ", { cfg: { agentControl: true } });
    void pickerItems(first.ctx).find((r) => r.key === "group:tools")!.run();
    expect(first.calls.at(-1)).toBe(`toggle:Tools proposals:${JSON.stringify({ agentControlGroups: ["tools"], agentControlAutoApply: [] })}`);
    const second = picker("/agent ", { cfg: { agentControl: true, agentControlGroups: ["tools", "prompt"] } });
    const rows = pickerItems(second.ctx);
    expect(rows.filter((r) => r.key.startsWith("auto:")).map((r) => r.key)).toEqual(["auto:tools"]); // prompt has nothing to tighten
    void rows.find((r) => r.key === "auto:tools")!.run();
    expect(second.calls.at(-1)).toBe(`toggle:Auto-apply stricter tools:${JSON.stringify({ agentControlAutoApply: ["tools"] })}`);
  });
});

describe("/approvals rows with the default gate", () => {
  const catalog = { ...EMPTY_CATALOG, approvalRequired: ["file-write", "shell-execute"] };
  const run = (cfg: Patch, toolNames: string[]) => {
    const patches: Patch[] = [];
    const p = picker("/approvals ", { cfg, toolNames, catalog, apply: (_w, patch) => void patches.push(patch) });
    return { rows: pickerItems(p.ctx), patches };
  };

  test("with nothing set the risky tools show locked on and Turn approvals off is offered", () => {
    const { rows, patches } = run({}, ["file-write"]);
    expect(rows.find((r) => r.key === "tool:file-write")).toMatchObject({ active: true, hint: "always asks" });
    expect(rows.find((r) => r.key === "on")).toBeUndefined();
    void rows.find((r) => r.key === "off")!.run();
    expect(patches).toEqual([{ approvalPolicy: { mode: "detach", tools: [], commands: [] }, askBeforeRiskyTools: false }]);
  });

  test("after the opt-out the tools are unlocked and a row turns the default back on", () => {
    const { rows, patches } = run({ askBeforeRiskyTools: false }, ["file-write"]);
    expect(rows.find((r) => r.key === "tool:file-write")).toMatchObject({ active: false, hint: "tool" });
    expect(rows.find((r) => r.key === "off")).toBeUndefined();
    void rows.find((r) => r.key === "on")!.run();
    expect(patches).toEqual([{ askBeforeRiskyTools: true }]);
  });
});

describe("pickerItems", () => {
  test("no rows until a picker command has an argument", () => {
    expect(pickerItems(picker("/model").ctx)).toEqual([]);
    expect(pickerItems(picker("/clear ").ctx)).toEqual([]);
    expect(pickerItems(picker("hello").ctx)).toEqual([]);
  });

  test("provider rows mark the current provider and run setProvider", () => {
    const { ctx, calls } = picker("/provider ");
    const rows = pickerItems(ctx).filter((r) => r.group === "Provider");
    expect(rows.map((r) => r.key)).toEqual(["provider:anthropic", "provider:ollama"]);
    expect(rows[1]).toMatchObject({ active: true, hint: "current" });
    void rows[0]!.run();
    expect(calls).toEqual(["provider:anthropic"]);
  });

  test("a blocked provider row shows its reason and does nothing; the current one is never blocked", () => {
    const { ctx, calls } = picker("/provider ", { providerBlocks: { anthropic: "no API key configured (ANTHROPIC_API_KEY)", ollama: "Ollama not reachable" } });
    const rows = pickerItems(ctx);
    expect(rows[0]).toMatchObject({ key: "provider:anthropic", disabled: "no API key configured (ANTHROPIC_API_KEY)", hint: "no API key configured (ANTHROPIC_API_KEY)" });
    void rows[0]!.run();
    expect(calls).toEqual([]);
    expect(rows[1]!.disabled).toBeUndefined();
  });

  test("model rows filter by the typed text and offer a custom id", () => {
    const rows = pickerItems(picker("/model llama3").ctx);
    expect(rows.map((r) => r.label)).toEqual(['Use "llama3"']);
    const all = pickerItems(picker("/model ").ctx).filter((r) => r.group === "Models for ollama");
    expect(all[0]).toMatchObject({ active: true, badge: "think", hint: "thinking model" });
  });

  test("PriceBook-only model rows sit in their own not-confirmed section", () => {
    const models = [
      { value: "grok-4", label: "Grok 4", listedBy: "static" as const },
      { value: "grok-3-mini", label: "grok-3-mini", listedBy: "price-book" as const },
    ];
    const rows = pickerItems(picker("/model ", { provider: "xai", model: "grok-4", models }).ctx);
    expect(rows.filter((r) => r.key === "grok-4" || r.key === "grok-3-mini").map((r) => [r.key, r.group])).toEqual([
      ["grok-4", "Models for xai"],
      ["grok-3-mini", "Known models (not confirmed live)"],
    ]);
  });

  test("/provider and /model open one list with both sections; the typed command leads", () => {
    const a = pickerItems(picker("/provider ").ctx);
    const b = pickerItems(picker("/model ").ctx);
    expect([...a.map((r) => r.key)].sort()).toEqual([...b.map((r) => r.key)].sort());
    expect(a.map((r) => r.group)).toEqual(["Provider", "Provider", "Models for ollama"]);
    expect(b.map((r) => r.group)).toEqual(["Models for ollama", "Provider", "Provider"]);
  });

  test("a multi row computes its patch from the config when it runs, not when it was built", () => {
    let cfg: Patch = { enableTools: false };
    const base = picker("/tools ").ctx;
    const calls: string[] = [];
    const ctx: PickerContext = {
      ...base,
      get cfg() { return cfg; },
      toggle: (what, patch) => void calls.push(`${what}:${JSON.stringify(patch())}`),
    };
    const power = pickerItems(ctx).find((r) => r.key === "power")!;
    expect(power).toMatchObject({ multi: true, label: "Turn tools on", active: false });
    cfg = { enableTools: true }; // a previous queued toggle already turned tools on
    void power.run();
    expect(calls).toEqual(['Tools on/off:{"enableTools":false}']);
  });

  test("workspace picker offers browse, and clear once a workspace is set", () => {
    const { ctx, calls } = picker("/workspace ", { workspace: "/repo" });
    const rows = pickerItems(ctx);
    expect(rows.map((r) => r.key)).toEqual(["/repo", "browse", "clear"]);
    void rows.find((r) => r.key === "browse")!.run();
    expect(calls).toEqual(["browse"]);
  });

  test("docs add row applies a new source and reports a duplicate", () => {
    const fresh = picker("/docs add ./notes.md");
    void pickerItems(fresh.ctx)[0]!.run();
    expect(fresh.calls).toEqual(["apply:Added ./notes.md"]);
    const dup = picker("/docs add ./notes.md", { cfg: { documents: [{ source: "./notes.md" }] } });
    void pickerItems(dup.ctx)[0]!.run();
    expect(dup.calls).toEqual(["info:Already added"]);
  });

  test("a selected tool the catalog does not list gets a row that unticks it (2026-11-11 QA: calculator)", () => {
    const catalog = {
      ...EMPTY_CATALOG,
      toolsets: { web: ["web-search", "http-get"] },
      builtinTools: [{ name: "web-search", label: "web-search" }],
      mcpServers: [{ serverId: "s1", name: "ctx7", tools: ["get-library-docs"] }],
    };
    const cfg = { tools: ["calculator", "web-search", "web", "get-library-docs"], enableTools: true };
    const { ctx, calls } = picker("/tools ", { cfg, catalog, toolNames: cfg.tools });
    const rows = pickerItems(ctx);
    const calc = rows.find((r) => r.key === "tool:calculator");
    expect(calc).toMatchObject({ multi: true, active: true, label: "calculator", hint: "not in the catalog" });
    expect(rows.filter((r) => r.key.startsWith("tool:")).map((r) => r.key)).toEqual(["tool:web-search", "tool:calculator"]);
    void calc!.run();
    expect(calls).toEqual(['toggle:calculator:{"tools":["web-search","web","get-library-docs"],"enableTools":true}']);
  });

  test("terminal rows patch from the config at run time", () => {
    const { ctx, calls } = picker("/terminal host");
    const rows = pickerItems(ctx);
    expect(rows.map((r) => r.key)).toEqual(["host"]);
    void rows[0]!.run();
    expect(calls[0]).toStartWith("apply:");
  });
});

describe("skill pickers", () => {
  const skills = [
    { name: "release-notes", description: "Write release notes", source: "workspace" as const, root: "/ws/.agents/skills" },
    { name: "review", description: "Review code", source: "claude" as const, root: "/ws/.claude/skills" },
  ];

  test("/skill <name> marks the skill for the next message only (no config PATCH)", () => {
    const queued: string[] = [];
    const { ctx, calls } = picker("/skill rel", { skills, toggleQueuedSkill: (n) => void queued.push(n) });
    const rows = pickerItems(ctx);
    expect(rows.map((r) => r.key)).toEqual(["once:release-notes"]);
    expect(rows[0]!.detail).toBe("Write release notes · .agents/skills");
    void rows[0]!.run();
    expect(queued).toEqual(["release-notes"]);
    expect(calls).toEqual([]);
  });

  test("/skills <name> pins by name for every turn (no scan root written)", () => {
    const { ctx, calls } = picker("/skills rev", { skills });
    void pickerItems(ctx)[0]!.run();
    expect(calls).toEqual(['toggle:Pin review:{"skills":{"paths":[],"activate":["review"]}}']);
  });

  test("/skills lists a workspace-scan toggle first; selecting it writes workspace: false and keeps pins", () => {
    const { ctx, calls } = picker("/skills ", { skills });
    const rows = pickerItems(ctx);
    expect(rows[0]).toMatchObject({ key: "workspace-scan", active: true, hint: "on" });
    void rows[0]!.run();
    expect(calls).toEqual(['toggle:Workspace skill folders:{"skills":{"paths":[],"workspace":false}}']);
    expect(pickerItems(picker("/skills rev", { skills }).ctx).map((r) => r.key)).toEqual(["review"]);
  });

  test("/skill with no workspace skills says where to put one", () => {
    const { ctx } = picker("/skill ", { skills: [] });
    expect(pickerItems(ctx).map((r) => r.label)).toEqual(["No skills in this workspace"]);
  });
});

describe("commandMenuItems", () => {
  const base = (input: string, over: Partial<CommandMenuContext> = {}): CommandMenuContext => ({
    slash: parseSlash(input),
    skills: [{ name: "review", description: "Review code", source: "workspace", root: "/ws/.agents/skills" }],
    queuedSkills: [],
    pinned: [],
    runCommand: () => {},
    completeCommand: () => {},
    toggleQueuedSkill: () => {},
    ...over,
  });

  test("lists matching commands, then skills", () => {
    const rows = commandMenuItems(base("/re"));
    expect(rows.map((r) => r.key)).toContain("rerun");
    expect(rows.at(-1)).toMatchObject({ key: "skill:review", hint: "skill", active: false });
  });

  test("a queued skill reads next message, a pinned one every turn; the detail names where it was found", () => {
    expect(commandMenuItems(base("/review", { queuedSkills: ["review"] })).at(-1)).toMatchObject({ hint: "next message", active: true });
    expect(commandMenuItems(base("/review", { pinned: ["review"] })).at(-1)).toMatchObject({ hint: "every turn", active: true });
    expect(commandMenuItems(base("/review")).at(-1)?.detail).toBe("Review code · .agents/skills");
  });

  test("empty once the user typed past the command", () => {
    expect(commandMenuItems(base("/model "))).toEqual([]);
    expect(commandMenuItems(base("plain"))).toEqual([]);
  });
});

describe("inlineMenuItems", () => {
  const skills = [
    { name: "code-review", description: "Review code", source: "workspace" as const, root: "/ws/.agents/skills" },
    { name: "review", description: "Review a diff", source: "workspace" as const, root: "/ws/.agents/skills" },
    { name: "codebase-health-sweep", description: "Find drift", source: "workspace" as const, root: "/ws/.agents/skills" },
  ];
  const ctx = (query: string | null, over: Partial<InlineMenuContext> = {}): InlineMenuContext => ({
    trigger: query === null ? null : { start: 4, end: 5 + query.length, query },
    skills,
    pinned: [],
    pick: () => {},
    ...over,
  });

  test("empty without a trigger", () => {
    expect(inlineMenuItems(ctx(null))).toEqual([]);
  });

  test("lists skills whose name starts with the partial first, then other matches", () => {
    expect(inlineMenuItems(ctx("rev")).map((r) => r.label)).toEqual(["/review", "/code-review"]);
    expect(inlineMenuItems(ctx("")).map((r) => r.label)).toEqual(["/code-review", "/review", "/codebase-health-sweep"]);
  });

  test("a row picks its skill from both Enter and Tab", () => {
    const picked: string[] = [];
    const [row] = inlineMenuItems(ctx("cod", { pick: (n) => void picked.push(n) }));
    void row?.run();
    row?.complete?.();
    expect(picked).toEqual(["code-review", "code-review"]);
  });

  test("a pinned skill reads every turn", () => {
    expect(inlineMenuItems(ctx("review", { pinned: ["review"] }))[0]).toMatchObject({ label: "/review", hint: "every turn", active: true });
  });
});

describe("/mcp rows", () => {
  const catalog = { ...EMPTY_CATALOG, mcpServers: [{ serverId: "s1", name: "docs", tools: ["docs/search", "docs/read"] }, { serverId: "s2", name: "git", tools: ["git/log"] }] };

  test("lists each saved server with its state, then the add row", () => {
    const { ctx } = picker("/mcp ", { catalog, cfg: { mcpServerIds: ["s1"], tools: ["docs/search", "docs/read"] } });
    const rows = pickerItems(ctx);
    expect(rows.map((r) => r.key)).toEqual(["mcp:s1", "mcp:s2", "add"]);
    expect(rows[0]).toMatchObject({ active: true, hint: "on for this chat", detail: "2 tools", multi: true });
    expect(rows[1]).toMatchObject({ active: false, hint: "off", detail: "1 tool" });
  });

  test("a server row attaches the server without naming its tools", () => {
    const { ctx, calls } = picker("/mcp git", { catalog });
    void pickerItems(ctx)[0]!.run();
    expect(calls).toEqual([`toggle:git:${JSON.stringify({ tools: [], mcpServerIds: ["s2"], enableTools: true })}`]);
  });

  test("a switched-off server is not in the menu (the catalog's mcpServers holds enabled ones)", () => {
    const withOff = { ...catalog, disabledMcpServers: [{ serverId: "s3", name: "off", tools: ["off/write"] }] };
    const { ctx } = picker("/mcp ", { catalog: withOff });
    expect(pickerItems(ctx).map((r) => r.key)).toEqual(["mcp:s1", "mcp:s2", "add"]);
  });

  test("/tools lists a selected tool of a switched-off server as unavailable, with its own words", () => {
    const withOff = { ...EMPTY_CATALOG, disabledMcpServers: [{ serverId: "s3", name: "off", tools: ["off/write"] }] };
    const { ctx } = picker("/tools ", { catalog: withOff, cfg: { tools: ["off/write", "calculator"], enableTools: true } });
    const rows = pickerItems(ctx);
    expect(rows.find((r) => r.key === "tool:off/write")?.hint).toBe("server disabled");
    expect(rows.find((r) => r.key === "tool:calculator")?.hint).toBe("not in the catalog");
  });

  test("the add row puts `/mcp add ` in the composer", () => {
    const { ctx, calls } = picker("/mcp ", { catalog });
    void pickerItems(ctx).find((r) => r.key === "add")!.run();
    expect(calls).toEqual(["draft:/mcp add "]);
  });

  test("`add <command|URL>` offers one row that adds the parsed server", () => {
    const added: string[] = [];
    const { ctx } = picker("/mcp add https://mcp.context7.com/mcp", { catalog, addMcp: (line) => void added.push(line) });
    const rows = pickerItems(ctx);
    expect(rows.map((r) => r.label)).toEqual(["Add context7"]);
    void rows[0]!.run();
    expect(added).toEqual(["https://mcp.context7.com/mcp"]);
  });

  test("`add` with a line that cannot be a server explains why instead of adding", () => {
    const { ctx, calls } = picker("/mcp add https://a.dev/mcp --header x", { catalog });
    const [row] = pickerItems(ctx);
    expect(row).toMatchObject({ key: "add:error" });
    void row!.run();
    expect(calls).toEqual(["info:Cannot add this server"]);
  });
});

describe("/tools disclosure + schema budget rows", () => {
  const rows = (input: string, cfg: Patch = {}) => {
    const patches: Patch[] = [];
    const p = picker(input, { cfg, apply: (_w, patch) => void patches.push(patch) });
    return { rows: pickerItems(p.ctx), patches };
  };

  test("disclosure rows list Auto first, then All and Discover; no Tier default and no index", () => {
    const d = rows("/tools disclosure").rows.filter((x) => x.key.startsWith("disclosure:")).map((x) => x.label);
    expect(d).toEqual(["Show tools: auto", "Show tools: all", "Show tools: discover"]);
  });

  test("the selected model's tier default is marked and active when nothing is stored", () => {
    const models = [{ value: "big", label: "Big", disclosureDefault: "discover" as const }];
    const p = picker("/tools disclosure", { cfg: {}, models, model: "big" });
    const r = pickerItems(p.ctx);
    expect(r.find((x) => x.key === "disclosure:discover")).toMatchObject({ label: "Show tools: discover (default)", active: true });
    expect(r.find((x) => x.key === "disclosure:auto")?.label).toBe("Show tools: auto");
  });

  test("a saved legacy index shows Auto as the active row", () => {
    const r = rows("/tools disclosure", { rawConfig: { tools: { disclosure: "index" } } }).rows;
    expect(r.find((x) => x.key === "disclosure:auto")?.active).toBe(true);
    expect(r.find((x) => x.key === "disclosure:all")?.active).toBe(false);
  });

  test("budget presets plus the framework default; picking one patches rawConfig.tools.schemaBudget, keeping other keys", () => {
    const { rows: r, patches } = rows("/tools budget", { rawConfig: { profile: "lean", tools: { disclosure: "all" } } });
    expect(r.map((x) => x.key)).toEqual(["budget:default", "budget:2000", "budget:4000", "budget:8000"]);
    void r.find((x) => x.key === "budget:2000")!.run();
    expect(patches).toEqual([{ rawConfig: { profile: "lean", tools: { disclosure: "all", schemaBudget: 2000 } } }]);
  });

  test("the default row clears a stored budget and is active when none is set", () => {
    const { rows: r, patches } = rows("/tools budget", { rawConfig: { tools: { schemaBudget: 2000 } } });
    expect(r.find((x) => x.key === "budget:2000")?.active).toBe(true);
    void r.find((x) => x.key === "budget:default")!.run();
    expect(patches).toEqual([{ rawConfig: {} }]);
  });

  test("a typed number is offered when valid; below 500 it is a disabled row carrying the error", () => {
    expect(rows("/tools budget 3000").rows.map((x) => x.key)).toEqual(["budget:n:3000"]);
    const bad = rows("/tools budget 499").rows;
    expect(bad).toHaveLength(1);
    expect(bad[0]?.disabled).toContain("500");
  });
});
