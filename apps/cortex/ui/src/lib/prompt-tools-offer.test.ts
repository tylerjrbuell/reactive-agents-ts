import { describe, expect, test } from "bun:test";
import { offerPromptTools, type OfferDeps } from "./prompt-tools-offer.js";
import { EMPTY_CATALOG, type QuickbarCatalog } from "./chat-quickbar-data.js";
import type { ToolSelectionFields, PromptConfigPatch } from "./prompt-attachments.js";

const catalog: QuickbarCatalog = {
  ...EMPTY_CATALOG,
  builtinTools: [{ name: "web-search", label: "Web search" }],
  mcpServers: [{ serverId: "live-id", name: "Live", tools: ["Live/read"] }],
  disabledMcpServers: [{ serverId: "off-id", name: "Off", tools: ["Off/write"] }],
};

function rig(start: ToolSelectionFields, cat: QuickbarCatalog = catalog) {
  let cfg = start;
  const seen: { infos: string[]; undos: Array<() => void | Promise<void>>; errors: string[]; titles: string[] } = { infos: [], undos: [], errors: [], titles: [] };
  const deps: OfferDeps = {
    loadCatalog: async () => cat,
    notify: {
      info: (title, message) => void seen.infos.push([title, message].filter(Boolean).join(" | ")),
      withUndo: (title, _message, onUndo) => void (seen.titles.push(title), seen.undos.push(onUndo)),
      error: (title) => void seen.errors.push(title),
    },
  };
  const io = {
    getCfg: () => cfg,
    apply: (p: PromptConfigPatch) => {
      cfg = { ...cfg, ...p };
    },
  };
  return { seen, deps, io, cfg: () => cfg };
}

describe("offerPromptTools", () => {
  test("adds the prompt's tools, says what was added, and Undo takes exactly that back", async () => {
    const r = rig({ tools: ["http-get"], mcpServerIds: [] });
    await offerPromptTools({ attachments: { tools: ["web-search"], mcpServerIds: ["live-id"] } }, r.io, r.deps);
    expect(r.cfg().tools).toEqual(["http-get", "web-search"]);
    expect(r.cfg().mcpServerIds).toEqual(["live-id"]);
    expect(r.seen.titles).toEqual(["Added tools: web-search, Live"]);
    await r.seen.undos[0]?.();
    expect(r.cfg().tools).toEqual(["http-get"]);
    expect(r.cfg().mcpServerIds).toEqual([]);
  });

  test("a prompt with no attachments does nothing at all", async () => {
    const r = rig({ tools: ["a"], mcpServerIds: [] });
    await offerPromptTools({ attachments: { tools: [], mcpServerIds: [] } }, r.io, r.deps);
    expect(r.seen.titles).toEqual([]);
    expect(r.seen.infos).toEqual([]);
    expect(r.cfg().tools).toEqual(["a"]);
  });

  test("a tool on a switched-off server is reported, never added", async () => {
    const r = rig({ tools: [], mcpServerIds: [] });
    await offerPromptTools({ attachments: { tools: ["Off/write"], mcpServerIds: ["off-id"] } }, r.io, r.deps);
    expect(r.cfg().tools).toEqual([]);
    expect(r.cfg().mcpServerIds).toEqual([]);
    expect(r.seen.infos).toEqual(["Prompt tools not available | Skipped: Off/write, Off"]);
  });

  test("an apply that fails says so and offers no Undo", async () => {
    const r = rig({ tools: [], mcpServerIds: [] });
    const deps = r.deps;
    await offerPromptTools({ attachments: { tools: ["web-search"], mcpServerIds: [] } }, { ...r.io, apply: () => Promise.reject(new Error("down")) }, deps);
    expect(r.seen.errors).toEqual(["Could not apply the prompt"]);
    expect(r.seen.undos).toEqual([]);
  });

  test("a catalog that fails to load still adds the names", async () => {
    const r = rig({ tools: [], mcpServerIds: [] }, EMPTY_CATALOG);
    await offerPromptTools({ attachments: { tools: ["Off/write"], mcpServerIds: [] } }, r.io, r.deps);
    expect(r.cfg().tools).toEqual(["Off/write"]);
  });
});

describe("offerPromptTools with run hints", () => {
  const cat: QuickbarCatalog = { ...catalog, strategies: [{ value: "reactive", label: "Reactive", description: "" }, { value: "plan-execute-reflect", label: "Plan", description: "" }] };
  const start = { tools: [] as string[], mcpServerIds: [] as string[], strategy: "reactive", provider: "ollama", model: "qwen3:4b", workspace: "", skills: { paths: [] as string[] } };
  const recipe = { tools: [], mcpServerIds: [], strategy: "plan-execute-reflect", model: "qwen3:14b" };

  test("applies the settings, words them, and Undo puts the previous values back", async () => {
    const r = rig(start, cat);
    await offerPromptTools({ attachments: recipe }, r.io, r.deps);
    expect(r.cfg().strategy).toBe("plan-execute-reflect");
    expect(r.cfg().model).toBe("qwen3:14b");
    expect(r.seen.titles).toEqual(["Set strategy plan-execute-reflect, model qwen3:14b"]);
    await r.seen.undos[0]?.();
    expect(r.cfg().strategy).toBe("reactive");
    expect(r.cfg().model).toBe("qwen3:4b");
  });

  test("a strategy the manifest does not list is skipped and named; the rest still applies", async () => {
    const r = rig(start, cat);
    await offerPromptTools({ attachments: { ...recipe, strategy: "made-up" } }, r.io, r.deps);
    expect(r.cfg().strategy).toBe("reactive");
    expect(r.cfg().model).toBe("qwen3:14b");
  });

  test("a provider without a key is skipped with its model, and only a setting that cannot apply says so", async () => {
    const r = rig(start, cat);
    r.deps.loadProviderBlocks = async () => ({ anthropic: "no API key configured (ANTHROPIC_API_KEY)" });
    await offerPromptTools({ attachments: { tools: [], mcpServerIds: [], provider: "anthropic", model: "claude-sonnet-5-5" } }, r.io, r.deps);
    expect(r.cfg().provider).toBe("ollama");
    expect(r.cfg().model).toBe("qwen3:4b");
    expect(r.seen.infos).toEqual(["Prompt settings not available | Skipped: provider anthropic (no API key configured (ANTHROPIC_API_KEY)), model claude-sonnet-5-5 (provider anthropic is not available)"]);
  });

  test("a workspace the server refuses is skipped; a good one is set", async () => {
    const r = rig(start, cat);
    r.deps.checkWorkspace = async (p) => (p === "/good" ? { ok: true, path: p } : { ok: false, error: "directory does not exist" });
    await offerPromptTools({ attachments: { tools: [], mcpServerIds: [], workspace: "/nope" } }, r.io, r.deps);
    expect(r.cfg().workspace).toBe("");
    await offerPromptTools({ attachments: { tools: [], mcpServerIds: [], workspace: "/good" } }, r.io, r.deps);
    expect(r.cfg().workspace).toBe("/good");
  });

  test("lookups are only made for the hints the prompt carries", async () => {
    const r = rig(start, cat);
    r.deps.loadProviderBlocks = async () => Promise.reject(new Error("must not be called"));
    r.deps.checkWorkspace = async () => Promise.reject(new Error("must not be called"));
    await offerPromptTools({ attachments: recipe }, r.io, r.deps);
    expect(r.cfg().strategy).toBe("plan-execute-reflect");
  });

  test("a failed lookup never blocks the pick", async () => {
    const r = rig(start, cat);
    r.deps.loadProviderBlocks = async () => Promise.reject(new Error("down"));
    r.deps.checkWorkspace = async () => Promise.reject(new Error("down"));
    await offerPromptTools({ attachments: { tools: [], mcpServerIds: [], provider: "openai", model: "m", workspace: "/w" } }, r.io, r.deps);
    expect(r.cfg().provider).toBe("openai");
    expect(r.cfg().workspace).toBe("/w");
  });

  test("the settings and the tools arrive as one pick with one Undo", async () => {
    const r = rig(start, cat);
    await offerPromptTools({ attachments: { ...recipe, tools: ["web-search"] } }, r.io, r.deps);
    expect(r.seen.titles).toEqual(["Added tools: web-search. Set strategy plan-execute-reflect, model qwen3:14b"]);
    await r.seen.undos[0]?.();
    expect(r.cfg()).toEqual(start);
  });
});
