import { describe, expect, test } from "bun:test";
import { offerPromptTools, type OfferDeps } from "./prompt-tools-offer.js";
import { EMPTY_CATALOG, type QuickbarCatalog } from "./chat-quickbar-data.js";
import type { ToolSelectionFields, ToolSelectionPatch } from "./prompt-attachments.js";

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
    apply: (p: ToolSelectionPatch) => {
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
    expect(r.seen.errors).toEqual(["Could not add the prompt's tools"]);
    expect(r.seen.undos).toEqual([]);
  });

  test("a catalog that fails to load still adds the names", async () => {
    const r = rig({ tools: [], mcpServerIds: [] }, EMPTY_CATALOG);
    await offerPromptTools({ attachments: { tools: ["Off/write"], mcpServerIds: [] } }, r.io, r.deps);
    expect(r.cfg().tools).toEqual(["Off/write"]);
  });
});
