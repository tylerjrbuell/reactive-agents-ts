import { describe, expect, test } from "bun:test";
import {
  applyPromptAttachments as applyTyped,
  attachmentAvailability,
  attachmentBrief,
  attachmentCount,
  attachmentSummary,
  attachmentNote,
  hasAttachments,
  normalizeAttachments,
  toggleAttachedServer,
  toggleAttachedTools,
  undoPromptAttachments,
  type AttachmentAvailability,
  type PromptAttachments,
  type ToolSelectionFields,
} from "./prompt-attachments.js";
import type { QuickbarCatalog } from "./chat-quickbar-data.js";
import { EMPTY_CATALOG } from "./chat-quickbar-data.js";

/** Configs in these tests are loose records (a chat session's stored config is one), so fields read back as `unknown`. */
type LooseCfg = ToolSelectionFields & Record<string, unknown>;
const applyPromptAttachments = (cfg: LooseCfg, a: PromptAttachments, v?: AttachmentAvailability) => applyTyped(cfg, a, v);

const att = (tools: string[] = [], mcpServerIds: string[] = []): PromptAttachments => ({ tools, mcpServerIds });

describe("applyPromptAttachments", () => {
  test("unions the prompt's tools and servers into the config, keeping every tool the user had", () => {
    const cfg = { tools: ["web-search", "my-tool"], mcpServerIds: ["s0"], prompt: "keep me" };
    const r = applyPromptAttachments(cfg, att(["git", "web-search"], ["s1"]));
    expect(r.config.tools).toEqual(["web-search", "my-tool", "git"]);
    expect(r.config.mcpServerIds).toEqual(["s0", "s1"]);
    expect(r.config.prompt).toBe("keep me");
    expect(r.added).toEqual(["git", "s1"]);
  });

  test("never removes: a prompt with fewer tools leaves the config alone", () => {
    const cfg = { tools: ["a", "b"], mcpServerIds: ["s"] };
    const r = applyPromptAttachments(cfg, att(["a"]));
    expect(r.config.tools).toEqual(["a", "b"]);
    expect(r.added).toEqual([]);
    expect(r.patch).toBeNull();
  });

  test("is idempotent: applying twice adds nothing the second time", () => {
    const first = applyPromptAttachments({ tools: [], mcpServerIds: [] }, att(["git"], ["s1"]));
    const second = applyPromptAttachments(first.config, att(["git"], ["s1"]));
    expect(second.added).toEqual([]);
    expect(second.config).toEqual(first.config);
  });

  test("undo removes exactly what the pick added and keeps tools the user changed since", () => {
    const cfg = { tools: ["web-search"], mcpServerIds: [] as string[] };
    const r = applyPromptAttachments(cfg, att(["git"], ["s1"]));
    expect({ ...r.config, ...undoPromptAttachments(r.config, r) }).toEqual(cfg);
    const later = { ...r.config, tools: [...(r.config.tools as string[]), "http-get"] };
    expect(undoPromptAttachments(later, r)).toEqual({ tools: ["web-search", "http-get"], mcpServerIds: [] });
  });

  test("tools switched off explicitly come back on, and undo switches them off again", () => {
    const r = applyPromptAttachments({ tools: [], mcpServerIds: [], enableTools: false }, att(["web-search"]));
    expect(r.patch?.enableTools).toBe(true);
    expect(undoPromptAttachments(r.config, r).enableTools).toBe(false);
  });

  test("a config with no enableTools key never gains one", () => {
    const r = applyPromptAttachments({ tools: [], mcpServerIds: [] }, att(["web-search"]));
    expect(r.patch).not.toHaveProperty("enableTools");
    expect(undoPromptAttachments(r.config, r)).not.toHaveProperty("enableTools");
  });

  test("tolerates a config with missing or malformed tool fields", () => {
    const r = applyPromptAttachments({ tools: "oops", mcpServerIds: undefined }, att(["git"]));
    expect(r.config.tools).toEqual(["git"]);
    expect(r.config.mcpServerIds).toEqual([]);
  });

  test("reports unavailable names instead of adding them or crashing", () => {
    const avail = { mcpServerIds: new Set(["live"]), mcpTools: new Set(["live/read"]), knownMcpTools: new Set(["live/read", "off/write"]) };
    const r = applyPromptAttachments({ tools: [], mcpServerIds: [] }, att(["web-search", "live/read", "off/write"], ["live", "off"]), avail);
    expect(r.config.tools).toEqual(["web-search", "live/read"]);
    expect(r.config.mcpServerIds).toEqual(["live"]);
    expect(r.unavailable).toEqual(["off/write", "off"]);
    expect(r.added).toEqual(["web-search", "live/read", "live"]);
  });

  test("without availability data nothing is judged unavailable", () => {
    const r = applyPromptAttachments({ tools: [], mcpServerIds: [] }, att(["x/y"], ["gone"]));
    expect(r.unavailable).toEqual([]);
    expect(r.config.mcpServerIds).toEqual(["gone"]);
  });

  test("a prompt with no attachments is a no-op", () => {
    const r = applyPromptAttachments({ tools: ["a"], mcpServerIds: [] }, att());
    expect(r.patch).toBeNull();
    expect(r.config.tools).toEqual(["a"]);
  });
});

describe("normalizeAttachments / hasAttachments", () => {
  test("reads the stored shape and tolerates anything else", () => {
    expect(normalizeAttachments({ tools: ["a", 1, "a", " "], mcpServerIds: ["s"] })).toEqual(att(["a"], ["s"]));
    expect(normalizeAttachments(undefined)).toEqual(att());
    expect(normalizeAttachments("x")).toEqual(att());
    expect(hasAttachments(att(["a"]))).toBe(true);
    expect(hasAttachments(att())).toBe(false);
  });
});

describe("editor toggles", () => {
  test("toggling a tool or a toolset adds missing tokens, and removes them when all are present", () => {
    expect(toggleAttachedTools(att(["a"]), ["b"]).tools).toEqual(["a", "b"]);
    expect(toggleAttachedTools(att(["a", "b"]), ["b"]).tools).toEqual(["a"]);
    expect(toggleAttachedTools(att(["a"]), ["a", "b"]).tools).toEqual(["a", "b"]);
    expect(toggleAttachedTools(att(["a", "b", "c"]), ["a", "b"]).tools).toEqual(["c"]);
    expect(toggleAttachedTools(att(["a"]), []).tools).toEqual(["a"]);
  });

  test("toggling a server attaches and detaches it, leaving tools alone", () => {
    expect(toggleAttachedServer(att(["t"], ["s"]), "s2")).toEqual(att(["t"], ["s", "s2"]));
    expect(toggleAttachedServer(att(["t"], ["s", "s2"]), "s")).toEqual(att(["t"], ["s2"]));
  });
});

describe("attachmentCount / attachmentSummary", () => {
  test("counts tools plus servers and words the tooltip", () => {
    expect(attachmentCount(att(["a", "b"], ["s"]))).toBe(3);
    expect(attachmentSummary(att(["a"], ["s"]), (id) => `Server ${id}`)).toBe("Brings: a, Server s");
    expect(attachmentSummary(att())).toBe("No tools attached");
  });
});

describe("attachmentBrief", () => {
  test("spells out a few names then says how many more, so a whole server's tools cannot run past the card", () => {
    const many = att(Array.from({ length: 11 }, (_, i) => `umami/tool_${i}`));
    expect(attachmentBrief(many)).toBe("Brings: umami/tool_0, umami/tool_1, umami/tool_2 +8 more");
    expect(attachmentBrief(many).length).toBeLessThan(80);
    expect(attachmentSummary(many)).toContain("umami/tool_10");
  });
  test("a short list is spelled out whole, and nothing attached says so", () => {
    expect(attachmentBrief(att(["a", "b"]))).toBe("Brings: a, b");
    expect(attachmentBrief(att())).toBe("No tools attached");
    expect(attachmentBrief(att(["a", "b", "c"]), undefined, 1)).toBe("Brings: a +2 more");
  });
});

describe("attachmentAvailability", () => {
  const catalog: QuickbarCatalog = {
    ...EMPTY_CATALOG,
    builtinTools: [{ name: "web-search", label: "Web search" }],
    mcpServers: [{ serverId: "live", name: "live", tools: ["live/read"] }],
    disabledMcpServers: [{ serverId: "off", name: "off", tools: ["off/write"] }],
  };

  test("enabled servers are available, disabled ones are known but not available", () => {
    const a = attachmentAvailability(catalog);
    expect(a?.mcpServerIds.has("live")).toBe(true);
    expect(a?.mcpServerIds.has("off")).toBe(false);
    expect(a?.mcpTools.has("live/read")).toBe(true);
    expect(a?.knownMcpTools.has("off/write")).toBe(true);
  });

  test("a catalog that failed to load gives no availability, so nothing is wrongly skipped", () => {
    expect(attachmentAvailability(EMPTY_CATALOG)).toBeUndefined();
  });
});

describe("attachmentNote", () => {
  test("names what was added and what was skipped", () => {
    const r = applyPromptAttachments({ tools: [], mcpServerIds: [] }, att(["git", "x/y"]), { mcpServerIds: new Set(), mcpTools: new Set(), knownMcpTools: new Set(["x/y"]) });
    expect(attachmentNote(r)).toEqual({ title: "Added tools: git", message: "Not available, skipped: x/y" });
  });

  test("nothing added and nothing skipped gives no note", () => {
    expect(attachmentNote(applyPromptAttachments({ tools: ["git"], mcpServerIds: [] }, att(["git"])))).toBeNull();
  });

  test("only skipped names still say so", () => {
    const r = applyPromptAttachments({ tools: [], mcpServerIds: [] }, att(["x/y"]), { mcpServerIds: new Set(), mcpTools: new Set(), knownMcpTools: new Set(["x/y"]) });
    expect(attachmentNote(r)).toEqual({ title: "Prompt tools not available", message: "Skipped: x/y" });
  });
});

describe("run hints beside tools", () => {
  const cfg = { tools: ["web-search"], mcpServerIds: [] as string[], strategy: "reactive", provider: "ollama", model: "qwen3:4b", workspace: "", skills: { paths: [] as string[] } };
  const recipe: PromptAttachments = { tools: ["git"], mcpServerIds: [], strategy: "plan-execute-reflect", model: "qwen3:14b", workspace: "/w", skills: { paths: ["./s"], activate: ["review"] } };

  test("normalizeAttachments reads the hints; none stays none", () => {
    expect(normalizeAttachments({ tools: ["a"], strategy: " plan-execute-reflect ", skills: { paths: ["p"] } })).toEqual({ tools: ["a"], mcpServerIds: [], strategy: "plan-execute-reflect", skills: { paths: ["p"], activate: [] } });
    expect(normalizeAttachments({ tools: ["a"] })).toEqual({ tools: ["a"], mcpServerIds: [] });
  });

  test("a prompt with only hints still counts as bringing something, and is summarised", () => {
    const only: PromptAttachments = { tools: [], mcpServerIds: [], strategy: "reactive", model: "m" };
    expect(hasAttachments(only)).toBe(true);
    expect(attachmentCount(only)).toBe(2);
    expect(attachmentSummary(only)).toBe("Brings: strategy reactive, model m");
  });

  test("one pick applies tools and run settings together in one patch", () => {
    const r = applyTyped(cfg, recipe);
    expect(r.patch).toEqual({
      tools: ["web-search", "git"],
      mcpServerIds: [],
      strategy: "plan-execute-reflect",
      model: "qwen3:14b",
      workspace: "/w",
      skills: { paths: ["./s"], activate: ["review"] },
    });
    expect(r.config.strategy).toBe("plan-execute-reflect");
  });

  test("hints alone make a patch with no tool keys, and unset hints leave the config alone", () => {
    const r = applyTyped(cfg, { tools: [], mcpServerIds: [], strategy: "plan-execute-reflect" });
    expect(r.patch).toEqual({ strategy: "plan-execute-reflect" });
    expect(applyTyped(cfg, { tools: [], mcpServerIds: [] }).patch).toBeNull();
  });

  test("undo takes back the tools and exactly the settings the pick changed, not ones the user changed since", () => {
    const r = applyTyped(cfg, recipe);
    const now = { ...r.config, model: "mine" };
    const back = { ...now, ...undoPromptAttachments(now, r) };
    expect(back).toEqual({ ...cfg, model: "mine", skills: { paths: [] } });
  });

  test("undo of a hints-only pick does not touch the tool lists", () => {
    const r = applyTyped(cfg, { tools: [], mcpServerIds: [], strategy: "plan-execute-reflect" });
    expect(undoPromptAttachments(r.config, r)).toEqual({ strategy: "reactive" });
  });

  test("the toast names tools and settings, and what was skipped", () => {
    const r = applyTyped(cfg, recipe, undefined, { strategies: new Set(["reactive"]) });
    expect(attachmentNote(r)).toEqual({
      title: "Added tools: git. Set model qwen3:14b, workspace /w, skills review, ./s",
      message: "Not available, skipped: strategy plan-execute-reflect (not a known strategy)",
    });
    const hintsOnly = applyTyped(cfg, { tools: [], mcpServerIds: [], strategy: "plan-execute-reflect", model: "qwen3:14b" });
    expect(attachmentNote(hintsOnly)?.title).toBe("Set strategy plan-execute-reflect, model qwen3:14b");
  });

  test("only skipped hints still say so", () => {
    const r = applyTyped(cfg, { tools: [], mcpServerIds: [], provider: "anthropic" }, undefined, { providerBlocks: { anthropic: "no API key configured" } });
    expect(r.patch).toBeNull();
    expect(attachmentNote(r)).toEqual({ title: "Prompt settings not available", message: "Skipped: provider anthropic (no API key configured)" });
  });

  test("picking twice changes nothing the second time", () => {
    const first = applyTyped(cfg, recipe);
    const second = applyTyped(first.config, recipe);
    expect(second.patch).toBeNull();
    expect(attachmentNote(second)).toBeNull();
  });
});
