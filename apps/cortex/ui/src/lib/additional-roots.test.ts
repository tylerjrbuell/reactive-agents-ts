import { describe, it, expect } from "bun:test";
import {
  accessOf,
  addRoot,
  isRootListed,
  hasWritableRoot,
  removeRoot,
  rootIssues,
  rootsBody,
  rootsFrom,
  rootsSummary,
  runRootsOf,
  setRootAccess,
} from "./additional-roots.js";
import { cortexRunsPostBody } from "./cortex-runs-post-body.js";
import { defaultConfig, hydrateAgentConfig } from "./types/agent-config.js";
import { AGENT_CONFIG_SECTIONS } from "./agent-config-sections.js";

const ROOTS = [{ path: "/data", access: "read-write" as const }, { path: "~/Downloads" }];

describe("extra directories list", () => {
  it("an entry without access reads as read only", () => {
    expect(accessOf({ path: "/a" })).toBe("read");
    expect(accessOf({ path: "/a", access: "read-write" })).toBe("read-write");
  });

  it("rootsFrom keeps path and valid access as stored, drops junk", () => {
    expect(rootsFrom([...ROOTS, { path: "/x", access: "root" }, { access: "read" }, "/y", null])).toEqual([...ROOTS, { path: "/x" }]);
    expect(rootsFrom(undefined)).toEqual([]);
  });

  it("rootsBody trims, drops empty and repeated paths, and is undefined for none", () => {
    expect(rootsBody([{ path: " /a ", access: "read-write" }, { path: "/a" }, { path: "  " }])).toEqual([{ path: "/a", access: "read-write" }]);
    expect(rootsBody([])).toBeUndefined();
    expect(rootsBody(undefined)).toBeUndefined();
  });

  it("isRootListed spots a path already in the list (trimmed), never an empty one", () => {
    const list = [{ path: "/a" }];
    expect(isRootListed(list, " /a ")).toBe(true);
    expect(isRootListed(list, "/b")).toBe(false);
    expect(isRootListed(list, "  ")).toBe(false);
  });

  it("add, set access and remove return new lists; add refuses empty and repeated paths", () => {
    const one = addRoot([], " /a ", "read-write");
    expect(one).toEqual([{ path: "/a", access: "read-write" }]);
    expect(addRoot(one, "/a")).toEqual(one);
    expect(addRoot(one, "   ")).toEqual(one);
    expect(setRootAccess(one, 0, "read")).toEqual([{ path: "/a", access: "read" }]);
    expect(removeRoot(one, 0)).toEqual([]);
  });

  it("flags an empty path, a repeat, ~user and a relative path; accepts absolute, ~ and ~/x", () => {
    expect(rootIssues(ROOTS)).toEqual([]);
    expect(rootIssues([{ path: "~" }, { path: "C:\\data" }])).toEqual([]);
    const msgs = rootIssues([{ path: "" }, { path: "/a" }, { path: "/a" }, { path: "~bob/x" }, { path: "rel/dir" }]).map((i) => [i.index, i.message]);
    expect(msgs.map((m) => m[0])).toEqual([0, 2, 3, 4]);
    expect(String(msgs[2]?.[1])).toContain("only ~ and ~/folder expand");
    expect(String(msgs[3]?.[1])).toContain("relative");
  });

  it("summarises and detects writable roots", () => {
    expect(rootsSummary([])).toBe("No extra directories");
    expect(rootsSummary([{ path: "/a" }])).toBe("1 extra directory");
    expect(rootsSummary(ROOTS)).toBe("2 extra directories (1 writable)");
    expect(hasWritableRoot(ROOTS)).toBe(true);
    expect(hasWritableRoot([{ path: "/a" }])).toBe(false);
  });

  it("runRootsOf reads run-started.config.builder.tools.additionalRoots, [] otherwise", () => {
    const cfg = { builder: { tools: { additionalRoots: [{ path: "/data", access: "read-write" }] } } };
    expect(runRootsOf(cfg)).toEqual([{ path: "/data", access: "read-write" }]);
    expect(runRootsOf({ builder: {} })).toEqual([]);
    expect(runRootsOf(undefined)).toEqual([]);
  });
});

describe("Lab config and request body", () => {
  it("round-trips: Lab list -> POST body -> same list; saved config hydrates back", () => {
    const body = cortexRunsPostBody("go", { ...defaultConfig(), additionalRoots: [...ROOTS] }) as { additionalRoots?: unknown };
    expect(body.additionalRoots).toEqual(ROOTS);
    expect(hydrateAgentConfig({ additionalRoots: body.additionalRoots }).additionalRoots).toEqual(ROOTS);
  });

  it("an agent without the field sends no key and old saves load with an empty list", () => {
    expect("additionalRoots" in (cortexRunsPostBody("go", defaultConfig()) as object)).toBe(false);
    expect(hydrateAgentConfig({ provider: "test" }).additionalRoots).toEqual([]);
  });

  it("the Tools section claims tools.additionalRoots so All framework options does not repeat it", () => {
    const tools = AGENT_CONFIG_SECTIONS.find((s) => s.id === "tools");
    expect(tools?.configPaths).toContain("tools.additionalRoots");
  });
});
