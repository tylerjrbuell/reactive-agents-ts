// Run: bun test packages/reasoning/src/kernel/capabilities/reason/tool-surface-named.test.ts
//
// QA 2026-12-22, trace 01MAFVMMCCE6W8R7XNCKCCERZW: "list the files ... using
// list-directory, then read package.json using file-read" -- `list-directory`
// was permitted and cataloged but pruned "hidden: lazy-undisclosed", so a 9B
// model said no such tool exists. A permitted tool the task names is pinned
// visible; permission is never widened.
//
// RED-ON-CUT: drop `namedSet` from the `owedSet` merge in `resolveToolSurface`
// -> the visible cells fail.
import { describe, it, expect } from "bun:test";
import { resolveToolSurface } from "./tool-surface.js";
import { toolsNamedInTask } from "./named-tools.js";
import type { ToolSchema } from "../attend/tool-formatting.js";
import { resolveHarnessConfig } from "../../../harness-config.js";

const mk = (name: string): ToolSchema => ({ name, description: `zzq ${name}`, parameters: [] }) as ToolSchema;
const DOMAIN = [
  "web-search", "crypto-price", "http-get", "file-read", "list-directory", "file-write",
  "file-edit", "grep", "code-execute", "load_mcp_server", "request_user_input",
].map(mk);
const META = [mk("recall"), mk("discover-tools"), mk("todo")];
const TASK = "First list the files and folders in the current directory using list-directory, then read package.json using file-read.";

const base = {
  finalAnswerSchema: mk("final-answer"),
  lazyMode: true,
  pressureCritical: false,
  // A live classification keeps the prune (no small-set shortcut): the live trace's path.
  hasClassification: true,
  requiredTools: [] as readonly string[],
  relevantTools: ["file-read"] as readonly string[],
  allowedTools: [] as readonly string[],
  toolsUsed: [] as readonly string[],
  discovered: [] as readonly string[],
  gateBlockedTools: [] as readonly string[],
  missingRequiredTools: [] as readonly string[],
  pruneMinTools: 15,
  harness: resolveHarnessConfig({ toolIndex: false }),
  augmented: [...DOMAIN, ...META],
  taskText: TASK,
  iteration: 0,
};
const visible = (r: { visible: readonly ToolSchema[] }) => r.visible.map((t) => t.name);

describe("a permitted tool the task names is on iteration 0's surface", () => {
  it("list-directory is visible and callable, with a reason", () => {
    const r = resolveToolSurface(base);
    expect(visible(r)).toContain("list-directory");
    expect(r.callable.map((t) => t.name)).toContain("list-directory");
    expect(r.reasons.get("list-directory")).toMatch(/^visible: named in the task/);
    // Unnamed tools still prune.
    expect(visible(r)).not.toContain("crypto-price");
  });

  it("a task that does not name it leaves it hidden", () => {
    const r = resolveToolSurface({ ...base, taskText: "List what is in the directory." });
    expect(visible(r)).not.toContain("list-directory");
  });

  // QA cycle 2: PR #531 skipped the named-tool pin under strict discover, so the
  // same task still lost `list-directory` there. Naming a tool is the task's own
  // disclosure; discover still hides every tool the task does not name.
  it("strict discover promotes a permitted tool the task names, and only that", () => {
    const harness = resolveHarnessConfig({ disclosureMode: "discover" });
    const r = resolveToolSurface({ ...base, harness });
    expect(visible(r)).toContain("list-directory");
    expect(r.callable.map((t) => t.name)).toContain("list-directory");
    expect(r.reasons.get("list-directory")).toMatch(/^visible: named in the task/);
    expect(visible(r)).not.toContain("crypto-price");
    const unnamed = resolveToolSurface({ ...base, harness, taskText: "List what is in the directory." });
    expect(visible(unnamed)).not.toContain("list-directory");
  });

  it("strict discover never widens permission: deny-list and allowlist still beat the task", () => {
    const harness = resolveHarnessConfig({ disclosureMode: "discover" });
    const denied = resolveToolSurface({ ...base, harness, forbiddenTools: ["list-directory"] });
    expect(visible(denied)).not.toContain("list-directory");
    const notCataloged = resolveToolSurface({ ...base, harness, taskText: "Use made-up-tool then list-directory." });
    expect(visible(notCataloged)).not.toContain("made-up-tool");
    const task = "Look it up with web-search, then read package.json using file-read.";
    const allowlisted = resolveToolSurface({ ...base, harness, taskText: task, allowedTools: ["file-read"] });
    expect(visible(allowlisted)).not.toContain("web-search");
  });

  it("a named tool does not stop the never-zero floor from adding the required tools", () => {
    const r = resolveToolSurface({
      ...base,
      augmented: [mk("discover-tools")],
      catalog: [mk("list-directory"), mk("file-read")],
      requiredTools: ["file-read"],
      relevantTools: [],
      hasClassification: true,
    });
    expect(visible(r)).toEqual(expect.arrayContaining(["list-directory", "file-read"]));
    expect(visible(r).filter((n) => n === "list-directory")).toHaveLength(1);
  });

  it("never widens permission: allowlist excluding it keeps it hidden", () => {
    // (file-read's sibling tools ride the file family, so name a tool outside it.)
    const task = "Look it up with web-search, then read package.json using file-read.";
    const open = resolveToolSurface({ ...base, taskText: task });
    expect(visible(open)).toContain("web-search");
    const r = resolveToolSurface({ ...base, taskText: task, allowedTools: ["file-read"] });
    expect(visible(r)).not.toContain("web-search");
  });

  it("never widens permission: the deny-list beats the task", () => {
    const r = resolveToolSurface({ ...base, forbiddenTools: ["list-directory"] });
    expect(visible(r)).not.toContain("list-directory");
    expect(r.universe.map((t) => t.name)).not.toContain("list-directory");
    expect(r.reasons.get("list-directory")).toMatch(/forbidden-by-contract/);
  });
});

describe("toolsNamedInTask", () => {
  const tools = [mk("list-directory"), mk("notion/notion-create-pages"), mk("github/create-issue"), mk("gitlab/create-issue"), mk("grep")];
  const named = (t: string) => toolsNamedInTask(t, tools);

  it("matches the exact name and the hyphen/underscore variant, case-insensitively", () => {
    expect(named("use list-directory now")).toEqual(["list-directory"]);
    expect(named("use list_directory now.")).toEqual(["list-directory"]);
    expect(named("Use LIST-DIRECTORY, then stop")).toEqual(["list-directory"]);
  });
  it("matches an unambiguous suffix after a server prefix", () => {
    expect(named("call notion-create-pages for it")).toEqual(["notion/notion-create-pages"]);
  });
  it("refuses an ambiguous suffix", () => {
    expect(named("call create-issue for it")).toEqual([]);
  });
  it("ignores a name inside a path, URL or longer hyphen-joined token", () => {
    expect(named("open src/list-directory/index.ts")).toEqual([]);
    expect(named("see https://x.dev/docs/list-directory.html")).toEqual([]);
    expect(named("the pre-list-directory step and list-directory-v2")).toEqual([]);
    expect(named("run grep. ok")).toEqual(["grep"]);
  });
  it("is empty without task text", () => {
    expect(toolsNamedInTask(undefined, tools)).toEqual([]);
    expect(toolsNamedInTask("  ", tools)).toEqual([]);
  });
});
