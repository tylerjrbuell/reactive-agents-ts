// Run: bun run repo test apps/cortex/server/tests/workspace-skills.test.ts
/**
 * Workspace skills (roadmap C5): Cortex lists the skills the agent can load with the
 * framework's own discovery at the session's workspace, chat agents always get
 * withSkills(), pins are names, and the cwd-relative roots older chat pins wrote are
 * rewritten so the pin still resolves when the workspace differs from the server cwd.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { getChatSession } from "../db/chat-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { skillsRouter } from "../api/skills.js";
import { chatSessionSkillListing, listWorkspaceSkills, migrateChatSkillsConfig, skillRootOf, withBuiltinCortexSkills } from "../services/workspace-skills.js";
import { cortexBuiltinSkillsDir } from "../services/skill-directories.js";
import { parseCortexSkillsConfig } from "../services/cortex-agent-config.js";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";

const skill = (dir: string, name: string, description = `${name} skill`) => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nDo ${name}.\n`);
};

let ws: string;
let cwd: string;
let home: string;
const prevHome = process.env.HOME;

beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), "cortex-ws-skills-"));
  cwd = mkdtempSync(join(tmpdir(), "cortex-cwd-skills-"));
  home = mkdtempSync(join(tmpdir(), "cortex-home-skills-"));
  skill(join(ws, ".agents", "skills"), "release-notes", "Write release notes the repo way");
  skill(join(ws, ".claude", "skills"), "claude-only");
  skill(join(ws, ".agent-7", "skills"), "agent-scoped");
  skill(join(cwd, "apps", "x", ".agents", "skills"), "old-pin");
  skill(join(home, ".agents", "skills"), "global-one");
  process.env.HOME = home;
});
afterAll(() => {
  process.env.HOME = prevHome;
  for (const d of [ws, cwd, home]) rmSync(d, { recursive: true, force: true });
});

describe("listWorkspaceSkills (framework discovery)", () => {
  it("lists workspace, .claude, agent-scoped and built-in Cortex skills with their source; globals stay off", () => {
    const l = listWorkspaceSkills({ root: ws, agentId: "agent-7" });
    const nonBuiltin = l.skills.filter((s) => s.source !== "builtin");
    expect(nonBuiltin.map((s) => [s.name, s.source])).toEqual([
      ["agent-scoped", "agent"],
      ["claude-only", "claude"],
      ["release-notes", "workspace"],
    ]);
    expect(l.skills.find((s) => s.name === "cortex-orchestration")?.source).toBe("builtin");
    expect(l.skills.find((s) => s.name === "release-notes")?.description).toBe("Write release notes the repo way");
    expect(l.scanned.some((d) => d.path.startsWith(home))).toBe(false);
  });
  it("global: true adds the user-global dirs", () => {
    const l = listWorkspaceSkills({ root: ws, global: true });
    expect(l.skills.find((s) => s.name === "global-one")?.source).toBe("global");
  });
  it("workspace: false skips default workspace dirs while keeping built-in Cortex skills, explicit paths, and global dirs", () => {
    const off = listWorkspaceSkills({ root: ws, agentId: "agent-7", workspace: false });
    expect(off.skills.every((s) => s.source === "builtin")).toBe(true);
    expect(off.skills.some((s) => s.name === "cortex-orchestration")).toBe(true);
    expect(off.scanned.map((d) => d.path)).toEqual([cortexBuiltinSkillsDir()]);

    // A default dir listed explicitly is still scanned; the other two stay out.
    const explicit = listWorkspaceSkills({ root: ws, agentId: "agent-7", paths: [".claude/skills"], workspace: false });
    expect(explicit.skills.filter((s) => s.source !== "builtin").map((s) => s.name)).toEqual(["claude-only"]);
    expect(explicit.scanned.map((d) => d.path)).toEqual([join(ws, ".claude", "skills"), cortexBuiltinSkillsDir()]);

    const withGlobal = listWorkspaceSkills({ root: ws, global: true, workspace: false });
    expect(withGlobal.skills.filter((s) => s.source !== "builtin").map((s) => s.name)).toEqual(["global-one"]);
    expect(withGlobal.scanned.some((d) => d.path.startsWith(ws))).toBe(false);
  });
});

describe("migrateChatSkillsConfig", () => {
  it("rewrites a cwd-relative pin root to absolute, drops a built-in root, keeps names", () => {
    const out = migrateChatSkillsConfig(
      { paths: ["apps/x/.agents/skills", ".agents/skills"], activate: ["old-pin"] },
      { root: ws, serverCwd: cwd },
    );
    expect(out).toEqual({ paths: [join(cwd, "apps", "x", ".agents", "skills")], activate: ["old-pin"] });
  });
  it("no config still yields one: every chat agent gets withSkills()", () => {
    expect(migrateChatSkillsConfig(undefined, { root: ws, serverCwd: cwd })).toEqual({ paths: [] });
  });
  it("a workspace-relative path that exists there wins over the cwd", () => {
    mkdirSync(join(ws, "more"), { recursive: true });
    expect(migrateChatSkillsConfig({ paths: ["more"] }, { root: ws, serverCwd: cwd }).paths).toEqual([join(ws, "more")]);
  });
  it("workspace: false is kept, and a default dir listed explicitly is no longer dropped", () => {
    expect(migrateChatSkillsConfig({ paths: [], workspace: false }, { root: ws, serverCwd: cwd })).toEqual({ paths: [], workspace: false });
    expect(migrateChatSkillsConfig({ paths: [".agents/skills"], workspace: false }, { root: ws, serverCwd: cwd })).toEqual({
      paths: [join(ws, ".agents", "skills")],
      workspace: false,
    });
  });
});

describe("chat sessions", () => {
  let db: Database;
  let svc: ChatSessionService;
  beforeAll(() => {
    db = new Database(":memory:");
    applySchema(db);
    svc = new ChatSessionService(db);
  });
  afterAll(async () => {
    await svc.disposeAll();
    db.close();
  });

  type ChatParamsOf = (sessionId: string, cfg: Record<string, unknown>, stableAgentId: string | undefined) => BuildCortexAgentParams;
  const paramsOf = (id: string): BuildCortexAgentParams => {
    const row = getChatSession(db, id)!;
    return (svc as unknown as { buildChatAgentParams: ChatParamsOf }).buildChatAgentParams(id, row.agentConfig, row.stableAgentId);
  };

  it("a chat with no skills config still gets withSkills() (desk runs do not)", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", enableTools: true, workspace: ws } });
    expect(paramsOf(id).skills).toEqual({ paths: [] });
    expect(parseCortexSkillsConfig(undefined)).toBeUndefined();
    expect(parseCortexSkillsConfig({ paths: [] })).toBeUndefined();
    expect(withBuiltinCortexSkills({ paths: [cortexBuiltinSkillsDir()] }, { root: ws }).paths).toEqual([cortexBuiltinSkillsDir()]);
  });

  it("pins are names and survive activate-only configs; global reaches the builder params", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", enableTools: true, workspace: ws, skills: { activate: ["release-notes"], global: true } } });
    expect(paramsOf(id).skills).toEqual({ paths: [], activate: ["release-notes"], global: true });
  });

  it("workspace: false alone is a skills config, reaches the chat builder params, and excludes workspace skills while keeping built-ins", async () => {
    expect(parseCortexSkillsConfig({ workspace: false })).toEqual({ paths: [], workspace: false });
    // Only `false` is stored, like the framework: `true` is the default and sets nothing.
    expect(parseCortexSkillsConfig({ workspace: true })).toBeUndefined();
    expect(parseCortexSkillsConfig({ paths: ["x"], workspace: true })).toEqual({ paths: ["x"] });

    const id = await svc.createSession({ agentConfig: { provider: "test", enableTools: true, workspace: ws, skills: { workspace: false } } });
    expect(paramsOf(id).skills).toEqual({ paths: [], workspace: false });
    const row = getChatSession(db, id)!;
    expect(chatSessionSkillListing(row, cwd).skills.every((s) => s.source === "builtin")).toBe(true);
    expect(chatSessionSkillListing(row, cwd).skills.some((s) => s.name === "release-notes")).toBe(false);

    const app = new Elysia().use(skillsRouter(CortexStoreServiceLive(db), db));
    const res = await app.handle(new Request(`http://localhost/api/skills/session/${id}`));
    const sessionBody = (await res.json()) as { skills: { name: string; source: string }[] };
    expect(sessionBody.skills.every((s) => s.source === "builtin")).toBe(true);
    const lab = await app.handle(new Request(`http://localhost/api/skills/workspace?root=${encodeURIComponent(ws)}&workspace=0&paths=${encodeURIComponent(".claude/skills")}`));
    const labBody = (await lab.json()) as { skills: { name: string; source: string }[] };
    expect(labBody.skills.filter((s) => s.source !== "builtin").map((s) => s.name)).toEqual(["claude-only"]);
  });

  it("the session listing discovers at the session workspace, not the server cwd", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", enableTools: true, workspace: ws } });
    const row = getChatSession(db, id)!;
    const listing = chatSessionSkillListing(row, cwd);
    expect(listing.root).toBe(ws);
    expect(listing.skills.map((s) => s.name)).toContain("release-notes");
    expect(listing.skills.map((s) => s.name)).not.toContain("old-pin");
    expect(skillRootOf({}, cwd)).toBe(cwd);
  });

  it("GET /api/skills/session/:id and /api/skills/workspace", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", enableTools: true, workspace: ws, skills: { activate: ["release-notes"] } } });
    const app = new Elysia().use(skillsRouter(CortexStoreServiceLive(db), db));
    const res = await app.handle(new Request(`http://localhost/api/skills/session/${id}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { root: string; pinned: string[]; skills: { name: string; source: string }[] };
    expect(body.root).toBe(ws);
    expect(body.pinned).toEqual(["release-notes"]);
    expect(body.skills.find((s) => s.name === "release-notes")?.source).toBe("workspace");

    const missing = await app.handle(new Request("http://localhost/api/skills/session/nope"));
    expect(missing.status).toBe(404);

    const wsRes = await app.handle(new Request(`http://localhost/api/skills/workspace?root=${encodeURIComponent(ws)}`));
    expect(((await wsRes.json()) as { skills: { name: string }[] }).skills.map((s) => s.name)).toContain("claude-only");
    const bad = await app.handle(new Request("http://localhost/api/skills/workspace?root=relative/dir"));
    expect(bad.status).toBe(400);

    // Detail reads only a SKILL.md discovery found for that scope.
    const file = join(ws, ".agents", "skills", "release-notes", "SKILL.md");
    const doc = await app.handle(new Request(`http://localhost/api/skills/workspace/file?root=${encodeURIComponent(ws)}&path=${encodeURIComponent(file)}`));
    expect(((await doc.json()) as { name: string }).name).toBe("release-notes");
    const outside = await app.handle(new Request(`http://localhost/api/skills/workspace/file?root=${encodeURIComponent(ws)}&path=${encodeURIComponent("/etc/passwd")}`));
    expect(outside.status).toBe(404);
  });
});

describe("built-in Cortex skills across workspace switches (Item 238)", () => {
  let emptyWs: string;
  let overrideWs: string;
  let db: Database;
  let svc: ChatSessionService;

  beforeAll(() => {
    emptyWs = mkdtempSync(join(tmpdir(), "cortex-empty-ws-"));
    overrideWs = mkdtempSync(join(tmpdir(), "cortex-override-ws-"));
    skill(
      join(overrideWs, ".agents", "skills"),
      "cortex-orchestration",
      "Workspace-local override for cortex-orchestration",
    );
    db = new Database(":memory:");
    applySchema(db);
    svc = new ChatSessionService(db);
  });

  afterAll(async () => {
    await svc.disposeAll();
    db.close();
    rmSync(emptyWs, { recursive: true, force: true });
    rmSync(overrideWs, { recursive: true, force: true });
  });

  it("exposes built-in Cortex skills in a brand-new external workspace with no .agents/skills folder", async () => {
    const listing = listWorkspaceSkills({ root: emptyWs });
    const names = listing.skills.map((s) => s.name);
    expect(names).toContain("cortex-orchestration");
    expect(names).toContain("cortex-runs");
    expect(names).toContain("cortex-inbox");
    expect(names).toContain("cortex-mcp");
    expect(names).toContain("cortex-settings");
    expect(names).toContain("cortex-lab");
    expect(listing.skills.find((s) => s.name === "cortex-orchestration")?.source).toBe("builtin");

    // Chat session rooted at the empty external workspace lists built-in Cortex skills too.
    const id = await svc.createSession({
      agentConfig: { provider: "test", enableTools: true, workspace: emptyWs },
    });
    const app = new Elysia().use(skillsRouter(CortexStoreServiceLive(db), db));
    const res = await app.handle(new Request(`http://localhost/api/skills/session/${id}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skills: { name: string; source: string; filePath: string }[] };
    const orch = body.skills.find((s) => s.name === "cortex-orchestration");
    expect(orch?.source).toBe("builtin");

    // Detail endpoint can read the built-in SKILL.md for the external workspace scope.
    const detailRes = await app.handle(
      new Request(
        `http://localhost/api/skills/workspace/file?root=${encodeURIComponent(emptyWs)}&path=${encodeURIComponent(orch!.filePath)}`,
      ),
    );
    expect(detailRes.status).toBe(200);
    expect(((await detailRes.json()) as { name: string }).name).toBe("cortex-orchestration");
  });

  it("deduplicates cleanly when workspace has a same-named skill and lets workspace override win", () => {
    const listing = listWorkspaceSkills({ root: overrideWs });
    const matches = listing.skills.filter((s) => s.name === "cortex-orchestration");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.source).toBe("workspace");
    expect(matches[0]?.description).toBe("Workspace-local override for cortex-orchestration");
    expect(listing.collisions.some((c) => c.name === "cortex-orchestration")).toBe(true);
    // Other built-in Cortex skills remain available alongside the override.
    expect(listing.skills.find((s) => s.name === "cortex-runs")?.source).toBe("builtin");
  });

  it("deduplicates cleanly when workspace is the Cortex package root itself (no duplicate entries)", () => {
    const cortexRoot = join(import.meta.dir, "..", "..");
    const listing = listWorkspaceSkills({ root: cortexRoot });
    const orchMatches = listing.skills.filter((s) => s.name === "cortex-orchestration");
    expect(orchMatches).toHaveLength(1);
    expect(listing.collisions).toEqual([]);
  });
});
