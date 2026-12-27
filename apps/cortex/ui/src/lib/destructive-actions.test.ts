/**
 * Guard: a destructive UI action asks first. QA round 5 found "Delete" in the chat row menu deleting
 * at once, while the same product confirms bot, budget and eval-set deletes.
 *
 * Two pins:
 *  1. Every module that issues an HTTP DELETE is listed in {@link DELETE_MODULES} (a reviewed
 *     decision). Add a DELETE call in a new module and this test fails until the entry is added,
 *     which is the moment to decide how the action confirms.
 *  2. Each destructive entry point below is called only from files that confirm first
 *     (`confirmAction`, or the inline "Confirm" pattern named in `marker`).
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" ? [] : sourceFiles(p);
    return /\.(svelte|ts)$/.test(name) && !/\.test\.ts$/.test(name) ? [p] : [];
  });
}

const FILES = sourceFiles(SRC).map((p) => ({ rel: relative(SRC, p), src: readFileSync(p, "utf8") }));
const text = (rel: string): string => FILES.find((f) => f.rel === rel)?.src ?? "";

/** Modules that send an HTTP DELETE, each reviewed for how its callers confirm. */
const DELETE_MODULES: readonly string[] = [
  "lib/autonomics.ts",
  "lib/bot-workers.ts",
  "lib/budgets.ts",
  "lib/channel-hub-api.ts",
  "lib/eval-cases.ts",
  "lib/gateway-api.ts",
  "lib/memory-studio.ts",
  "lib/provider-keys.ts",
  "lib/stores/chat-goal.ts",
  "lib/stores/chat-proposals.ts", // dismissing an offer card: not destructive
  "lib/stores/chat-store.ts",
  "lib/stores/gateway-agents-store.ts",
  "lib/stores/lab-skills-store.ts",
  "lib/stores/prompt-store.ts",
  "lib/stores/run-store.ts",
  "lib/tools-page-data.ts",
  "lib/triggers.ts",
  "lib/trust-rules.ts", // 1-click revoke of a TrustGrant (reversible via Renew)
  "lib/variables-data.ts",
  "lib/voice/voice-api.ts",
  "lib/workspace-trust.ts", // 1-click revoke of a workspace trust grant (reversible by re-trusting)
  "routes/runs/+page.svelte", // bulk delete behind showBulkDeleteConfirm
];

/** Entry point -> the files allowed to call it, each with the marker proving it asks first. */
const GUARDED: readonly { readonly call: string; readonly callers: ReadonlyArray<readonly [string, string]> }[] = [
  { call: "chatStore.deleteSession(", callers: [["lib/components/ChatSessionList.svelte", "confirmAction("]] },
  { call: "deleteCase(", callers: [["lib/components/evals/EvalCaseDrawer.svelte", "confirmAction("]] },
  { call: "deleteSet(", callers: [["routes/evals/+page.svelte", "confirmAction("]] },
  {
    call: "promptStore.delete(",
    callers: [
      ["lib/components/PromptLibrary.svelte", "confirmAction("],
      ["lib/components/PromptManager.svelte", "deleteTarget"],
    ],
  },
  { call: "api.removeKey(", callers: [["lib/components/settings/VoiceEndpointBlock.svelte", "confirmAction("]] },
  { call: "settingsStore.reset(", callers: [["routes/settings/+page.svelte", "confirmAction("]] },
  { call: "chatGoalStore.removeSchedule(", callers: [["lib/components/ChatGoalBar.svelte", "confirmAction("]] },
  { call: "removeBudget(", callers: [["lib/components/budgets/BudgetsSection.svelte", "confirmAction("]] },
];

describe("destructive UI actions confirm first", () => {
  it("every module that sends an HTTP DELETE is a reviewed entry", () => {
    const found = FILES.filter((f) => /method: "DELETE"|\(\s*"DELETE"|send\("DELETE"\)|json\("DELETE"\)|jsonInit\("DELETE"\)/.test(f.src))
      .map((f) => f.rel)
      .sort();
    expect(found).toEqual([...DELETE_MODULES].sort());
  });

  for (const { call, callers } of GUARDED) {
    it(`${call} is only called from files that ask first`, () => {
      const allowed = new Map(callers);
      const using = FILES.filter((f) => f.src.includes(call) && !/export (async )?function|export const /.test(f.src.split(call)[0]!.slice(-80)));
      // The defining store/module may mention its own call; only UI callers matter.
      const ui = using.filter((f) => f.rel.endsWith(".svelte") || f.rel.startsWith("routes/"));
      expect(ui.map((f) => f.rel).sort()).toEqual([...allowed.keys()].sort());
      for (const [rel, marker] of allowed) expect(text(rel)).toContain(marker);
    });
  }
});
