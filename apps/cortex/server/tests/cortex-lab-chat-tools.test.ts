import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { openDatabase } from "../db/schema.js";
import { appendChatTurn, createChatSession } from "../db/chat-queries.js";
import { insertCase, insertSet } from "../db/eval-queries.js";
import {
  DESK_APPROVAL_GATED_TOOL_NAMES,
  DESK_SAFE_TOOL_NAMES,
  DESK_SKILL_CATALOG_MAX_TOKENS,
  DESK_SKILL_TOOL_NAMES,
  loadDeskSkillCatalog,
  matchDeskSkillPacks,
} from "../services/cortex-desk-skills.js";
import {
  DeskTurnState,
  hasPersistedDeskActivations,
  makeDeskChatTools,
} from "../services/cortex-desk-chat-tools.js";
import { makeLabChatTools } from "../services/cortex-lab-chat-tools.js";

const tempDirs: string[] = [];

function makeTestDb() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-lab-tools-"));
  tempDirs.push(dir);
  return openDatabase(join(dir, "cortex.db"));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("cortex-lab skill pack", () => {
  it("loads compact SKILL.md catalog and partitions safe vs approval-gated tools", () => {
    const catalog = loadDeskSkillCatalog("cortex-lab");
    expect(catalog).not.toBeNull();
    expect(catalog?.name).toBe("cortex-lab");
    expect(catalog?.catalogTokens).toBeGreaterThan(0);
    expect(catalog?.catalogTokens).toBeLessThanOrEqual(DESK_SKILL_CATALOG_MAX_TOKENS);

    const safe = new Set<string>(DESK_SAFE_TOOL_NAMES);
    const gated = new Set<string>(DESK_APPROVAL_GATED_TOOL_NAMES);
    expect(DESK_SKILL_TOOL_NAMES["cortex-lab"]).toEqual([
      "list_lab_agents",
      "save_lab_agent",
      "delete_lab_agent",
      "list_skills",
      "delete_skill",
      "set_agent_skill_mode",
      "list_eval_cases",
      "run_eval_case",
      "eval_gate",
    ]);
    for (const tool of ["list_lab_agents", "list_skills", "list_eval_cases", "eval_gate"]) {
      expect(safe.has(tool)).toBe(true);
      expect(gated.has(tool)).toBe(false);
    }
    for (const tool of [
      "save_lab_agent",
      "delete_lab_agent",
      "delete_skill",
      "set_agent_skill_mode",
      "run_eval_case",
    ]) {
      expect(gated.has(tool)).toBe(true);
      expect(safe.has(tool)).toBe(false);
    }
  });

  it("matches lab/skills/eval intents deterministically and isolates unrelated turns", () => {
    expect(matchDeskSkillPacks("write a poem about clouds")).toEqual([]);
    expect(matchDeskSkillPacks("explain async await")).toEqual([]);

    expect(matchDeskSkillPacks("list my lab agents")).toEqual(["cortex-lab"]);
    expect(matchDeskSkillPacks("save a new lab agent")).toEqual(["cortex-lab"]);
    expect(matchDeskSkillPacks("list my skills")).toEqual(["cortex-lab"]);
    expect(matchDeskSkillPacks("delete skill old-skill")).toEqual(["cortex-lab"]);
    expect(matchDeskSkillPacks("list eval cases")).toEqual(["cortex-lab"]);
    expect(matchDeskSkillPacks("run eval case ec_123")).toEqual(["cortex-lab"]);
  });

  it("rehydrates sticky cortex-lab activation across cold restarts", async () => {
    const db = makeTestDb();
    const sessionId = createChatSession(db, { name: "Lab Test", agentConfig: {} });
    appendChatTurn(db, { sessionId, role: "user", content: "list my lab agents", tokensUsed: 0 });
    appendChatTurn(db, {
      sessionId,
      role: "assistant",
      content: "Here are your agents.",
      tokensUsed: 0,
      toolsUsed: ["list_lab_agents"],
    });

    const freshState = new DeskTurnState();
    expect(freshState.packs(sessionId, db)).toEqual(["cortex-lab"]);
    expect(hasPersistedDeskActivations([
      {
        id: 1,
        sessionId,
        role: "assistant",
        content: "ok",
        tokensUsed: 0,
        costUsd: 0,
        costKnown: true,
        ts: Date.now(),
        toolsUsed: ["list_eval_cases"],
      },
    ])).toEqual(["cortex-lab"]);
  });

  it("uses flat schemas, approval gates on mutations, and never leaks secrets", async () => {
    const db = makeTestDb();
    const mutations: string[] = [];
    const tools = makeLabChatTools({
      db,
      runEvalCase: async (caseId) => ({ ok: true, batchId: `batch_${caseId}` }),
      setAgentSkillMode: async (agentId, name, mode) => ({ ok: true, agentId, name, mode }),
      onResourceMutated: (resource, action, id) => {
        mutations.push(`${resource}:${action}:${id ?? ""}`);
      },
    });

    const byName = new Map(tools.map((t) => [t.definition.name, t]));
    for (const tool of tools) {
      for (const param of tool.definition.parameters) {
        expect(param.type).not.toBe("object");
      }
    }

    for (const gatedName of [
      "save_lab_agent",
      "delete_lab_agent",
      "delete_skill",
      "set_agent_skill_mode",
      "run_eval_case",
    ]) {
      expect(byName.get(gatedName)?.definition.requiresApproval).toBe(true);
      expect(byName.get(gatedName)?.definition.riskLevel).toBe("high");
    }

    // Save an agent (including a secret-looking field to ensure non-leakage on read)
    const savedRaw = await Effect.runPromise(
      byName.get("save_lab_agent")!.handler({
        name: "Research Bot",
        type: "ad-hoc",
        provider: "anthropic",
        model: "claude-sonnet-4",
        strategy: "reactive",
        maxIterations: 12,
      }) as Effect.Effect<string, unknown>,
    );
    const saved = JSON.parse(savedRaw) as { ok: boolean; agentId: string };
    expect(saved.ok).toBe(true);

    // Inject a raw secret into config directly in DB to verify list_lab_agents never leaks it
    db.prepare("UPDATE cortex_agents SET config = ? WHERE agent_id = ?").run(
      JSON.stringify({
        provider: "anthropic",
        model: "claude-sonnet-4",
        apiKey: "sk-ant-super-secret-value",
        env: { TOKEN: "secret-token-999" },
      }),
      saved.agentId,
    );

    const listedAgentsRaw = await Effect.runPromise(
      byName.get("list_lab_agents")!.handler({}) as Effect.Effect<string, unknown>,
    );
    expect(listedAgentsRaw).toContain("Research Bot");
    expect(listedAgentsRaw).not.toContain("sk-ant-super-secret-value");
    expect(listedAgentsRaw).not.toContain("secret-token-999");

    // Create + list + delete SQLite skill
    const skillInsert = db
      .prepare("INSERT INTO skills (name, description, content, created_at) VALUES (?, ?, ?, ?)")
      .run("triage", "Triage skill", "Use checklist", Date.now());
    const skillId = String(skillInsert.lastInsertRowid);

    const skillsRaw = await Effect.runPromise(
      byName.get("list_skills")!.handler({ limit: 10 }) as Effect.Effect<string, unknown>,
    );
    expect(skillsRaw).toContain("triage");

    const delSkillRaw = await Effect.runPromise(
      byName.get("delete_skill")!.handler({ id: skillId }) as Effect.Effect<string, unknown>,
    );
    expect(JSON.parse(delSkillRaw).deleted).toBe(true);

    // Living agent skill mode
    const modeRaw = await Effect.runPromise(
      byName.get("set_agent_skill_mode")!.handler({
        agentId: saved.agentId,
        skillName: "triage",
        mode: "locked",
      }) as Effect.Effect<string, unknown>,
    );
    expect(JSON.parse(modeRaw)).toEqual({
      ok: true,
      agentId: saved.agentId,
      skillName: "triage",
      mode: "locked",
    });

    // Eval sets + cases + run
    insertSet(db, { id: "es_1", name: "Smoke", description: "Basic checks" });
    insertCase(db, {
      id: "ec_1",
      setId: "es_1",
      name: "Check 1",
      task: "Say hi",
      launch: { provider: "anthropic", model: "claude-sonnet-4" },
      expectations: [],
    });

    const evalsRaw = await Effect.runPromise(
      byName.get("list_eval_cases")!.handler({ limit: 10 }) as Effect.Effect<string, unknown>,
    );
    expect(evalsRaw).toContain("ec_1");
    expect(evalsRaw).toContain("Check 1");

    const runEvalRaw = await Effect.runPromise(
      byName.get("run_eval_case")!.handler({ caseId: "ec_1" }) as Effect.Effect<string, unknown>,
    );
    expect(JSON.parse(runEvalRaw)).toEqual({ ok: true, caseId: "ec_1", batchId: "batch_ec_1" });

    // Delete agent
    const delAgentRaw = await Effect.runPromise(
      byName.get("delete_lab_agent")!.handler({ agentId: saved.agentId }) as Effect.Effect<string, unknown>,
    );
    expect(JSON.parse(delAgentRaw).deleted).toBe(true);

    expect(mutations).toEqual([
      `lab:create:${saved.agentId}`,
      `skills:delete:${skillId}`,
      `skills:mode:${saved.agentId}`,
      "evals:run:ec_1",
      `lab:delete:${saved.agentId}`,
    ]);
  });

  it("is exposed via makeDeskChatTools when cortex-lab is active", () => {
    const db = makeTestDb();
    const tools = makeDeskChatTools(["cortex-lab"], { db });
    expect(tools.map((t) => t.definition.name)).toEqual([...DESK_SKILL_TOOL_NAMES["cortex-lab"]]);
  });
});
