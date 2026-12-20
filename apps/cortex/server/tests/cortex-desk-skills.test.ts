import { describe, expect, it } from "bun:test";
import {
  DESK_APPROVAL_GATED_TOOL_NAMES,
  DESK_SAFE_TOOL_NAMES,
  DESK_SKILL_CATALOG_MAX_TOKENS,
  DESK_SKILL_PACK_NAMES,
  DESK_SKILL_TOOL_NAMES,
  composeDeskTurnSkills,
  deskSkillDir,
  deskSkillFile,
  loadDeskSkillCatalog,
  matchDeskSkillPacks,
  resolveDeskPacksForTurn,
  withDeskSkills,
} from "../services/cortex-desk-skills.js";

describe("cortex desk skill packs (Layer 1 & 2)", () => {
  it("bundles all 5 SKILL.md files with compact catalog entries", () => {
    expect(DESK_SKILL_PACK_NAMES).toEqual([
      "cortex-runs",
      "cortex-inbox",
      "cortex-mcp",
      "cortex-settings",
      "cortex-lab",
    ]);
    for (const name of DESK_SKILL_PACK_NAMES) {
      const catalog = loadDeskSkillCatalog(name);
      expect(catalog).not.toBeNull();
      expect(catalog?.name).toBe(name);
      expect(catalog?.filePath).toBe(deskSkillFile(name));
      expect(catalog?.catalogTokens).toBeGreaterThan(0);
      expect(catalog?.catalogTokens).toBeLessThanOrEqual(DESK_SKILL_CATALOG_MAX_TOKENS);
      expect(catalog?.bodyTokens).toBeGreaterThan(0);
    }
  });

  it("matches each pack deterministically and isolates unrelated casual turns", () => {
    expect(matchDeskSkillPacks("hello, how are you?")).toEqual([]);
    expect(matchDeskSkillPacks("explain closures in JavaScript")).toEqual([]);
    expect(matchDeskSkillPacks("write a haiku about rain")).toEqual([]);
    expect(matchDeskSkillPacks("")).toEqual([]);

    expect(matchDeskSkillPacks("list my recent runs")).toEqual(["cortex-runs"]);
    expect(matchDeskSkillPacks("why did run abc123 fail?")).toEqual(["cortex-runs"]);
    expect(matchDeskSkillPacks("cancel run xyz")).toEqual(["cortex-runs"]);
    expect(matchDeskSkillPacks("rerun the last failed run")).toEqual(["cortex-runs"]);
    expect(matchDeskSkillPacks("delete run r-42")).toEqual(["cortex-runs"]);

    expect(matchDeskSkillPacks("show pending inbox items")).toEqual(["cortex-inbox"]);
    expect(matchDeskSkillPacks("approve decision gate g-1")).toEqual(["cortex-inbox"]);
    expect(matchDeskSkillPacks("any waiting work items?")).toEqual(["cortex-inbox"]);

    expect(matchDeskSkillPacks("list my mcp servers")).toEqual(["cortex-mcp"]);
    expect(matchDeskSkillPacks("disable the github mcp server")).toEqual(["cortex-mcp"]);
    expect(matchDeskSkillPacks("test mcp server local-fs")).toEqual(["cortex-mcp"]);
    expect(matchDeskSkillPacks("delete mcp server old-server")).toEqual(["cortex-mcp"]);

    expect(matchDeskSkillPacks("show my cortex settings summary")).toEqual(["cortex-settings"]);
    expect(matchDeskSkillPacks("which providers are configured?")).toEqual(["cortex-settings"]);
    expect(matchDeskSkillPacks("show model calibration for qwen3:4b")).toEqual(["cortex-settings"]);
    expect(matchDeskSkillPacks("what is my budget spend utilization?")).toEqual(["cortex-settings"]);
    expect(matchDeskSkillPacks("switch to light mode")).toEqual(["cortex-settings"]);
    expect(matchDeskSkillPacks("turn on reduce motion")).toEqual(["cortex-settings"]);
    expect(matchDeskSkillPacks("change my default model to qwen3:8b")).toEqual(["cortex-settings"]);
    expect(matchDeskSkillPacks("set my daily budget limit to 5")).toEqual(["cortex-settings"]);
    expect(matchDeskSkillPacks("cortex-settings-readonly")).toEqual(["cortex-settings"]);
  });

  it("keeps safe reads/preferences and approval-gated mutations cleanly partitioned", () => {
    const safe = new Set<string>(DESK_SAFE_TOOL_NAMES);
    const gated = new Set<string>(DESK_APPROVAL_GATED_TOOL_NAMES);
    for (const tool of [
      "list_runs",
      "get_run_summary",
      "list_inbox_items",
      "list_mcp_servers",
      "get_cortex_settings_summary",
      "get_model_calibration",
      "update_cortex_preference",
    ]) {
      expect(safe.has(tool)).toBe(true);
      expect(gated.has(tool)).toBe(false);
    }
    for (const tool of [
      "cancel_run",
      "rerun_run",
      "delete_run",
      "resolve_decision_gate",
      "set_mcp_server_enabled",
      "test_mcp_server",
      "delete_mcp_server",
      "update_budget_limit",
    ]) {
      expect(gated.has(tool)).toBe(true);
      expect(safe.has(tool)).toBe(false);
    }
    expect(DESK_SKILL_TOOL_NAMES["cortex-settings"]).toEqual([
      "get_cortex_settings_summary",
      "get_model_calibration",
      "update_cortex_preference",
      "update_budget_limit",
    ]);
  });

  it("supports sticky follow-ups, explicit skill pins, and legacy cortex-settings-readonly alias", () => {
    expect(
      resolveDeskPacksForTurn({
        message: "hello",
        pinnedSkills: ["cortex-settings-readonly"],
      }),
    ).toEqual(["cortex-settings"]);
    expect(
      resolveDeskPacksForTurn({
        message: "ok go ahead",
        activePacks: ["cortex-runs"],
      }),
    ).toEqual(["cortex-runs"]);

    expect(
      resolveDeskPacksForTurn({
        message: "hello",
        pinnedSkills: ["cortex-mcp"],
      }),
    ).toEqual(["cortex-mcp"]);

    expect(
      resolveDeskPacksForTurn({
        message: "list my runs and check my mcp servers",
      }),
    ).toEqual(["cortex-runs", "cortex-mcp"]);
  });

  it("wires skill paths and pins without duplicating entries", () => {
    const base = { paths: ["/other"] };
    const unchanged = withDeskSkills(base, []);
    expect(unchanged).toEqual(base);

    const updated = withDeskSkills(base, ["cortex-runs", "cortex-mcp"], { pin: true });
    expect(updated.paths).toEqual(["/other", deskSkillDir()]);
    expect(updated.activate).toEqual(["cortex-runs", "cortex-mcp"]);

    const deduped = withDeskSkills(updated, ["cortex-runs"], { pin: true });
    expect(deduped.paths).toEqual(["/other", deskSkillDir()]);
    expect(deduped.activate).toEqual(["cortex-runs", "cortex-mcp"]);

    expect(composeDeskTurnSkills(["cortex-runs"], ["cortex-runs", "cortex-inbox"])).toEqual([
      "cortex-runs",
      "cortex-inbox",
    ]);
  });
});
