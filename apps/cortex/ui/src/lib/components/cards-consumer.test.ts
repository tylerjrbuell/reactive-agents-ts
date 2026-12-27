/**
 * Consumer pin: Cortex draws its approval and question cards, the extra-directories list and the
 * config section shell with the blocks of `@reactive-agents/svelte/components` (read from the
 * package's built `dist`). The blocks' own cases live in `packages/svelte/tests/cards.test.ts`;
 * this proves the published entry point resolves and pins the one Cortex-owned decision the
 * blocks cannot: WHICH Dismiss each card wires (a hide, or a decision sent to the server).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "svelte/server";
import type { Component } from "svelte";
import { registerSvelteLoader } from "./kit/test-render.js";

registerSvelteLoader();
const { ApprovalCard, QuestionCard } = await import("@reactive-agents/svelte/components");

const html = <P extends object>(c: Component<P>, props: NoInfer<P>): string => render(c, { props }).body;
const actions = (h: string): string[] => [...h.matchAll(/data-action="([a-z-]+)"/g)].map((m) => m[1] ?? "");
const src = (file: string): string => readFileSync(join(import.meta.dir, file), "utf8");
const noop = () => {};

describe("Cortex consumes the approval and question cards from @reactive-agents/svelte", () => {
  test("an approval card names the tool and offers Approve, Deny and a hide", () => {
    const out = html(ApprovalCard, { approval: { runId: "r", gateId: "g", toolName: "shell-execute", args: { command: "ls" } }, onApprove: noop, onDeny: noop, onHide: noop });
    expect(out).toContain("shell-execute");
    expect(actions(out)).toEqual(["approve", "deny", "hide"]);
  });

  test("a question card shows the prompt and a Dismiss that decides", () => {
    const out = html(QuestionCard, { question: { runId: "r", interactionId: "i", kind: "confirmation", prompt: "Proceed?", schema: {} }, onReply: noop, onDismiss: noop });
    expect(out).toContain("Proceed?");
    expect(actions(out)).toEqual(["yes", "no", "dismiss"]);
  });
});

describe("which Dismiss / Stop turn each Cortex card wires", () => {
  test("approval cards (durable and live) use CortexApprovalCard with clean 3-action Stop turn and zero duplicate Dismiss / ApprovalStopButton", () => {
    expect(src("CortexApprovalCard.svelte")).toContain("<ApprovalCard");
    for (const file of ["ChatApprovalCards.svelte", "ChatLiveApproval.svelte"]) {
      const s = src(file);
      expect(s).toContain("<CortexApprovalCard");
      expect(s).toContain("onStopTurn={() => void ");
      expect(s).not.toContain("ApprovalStopButton");
      expect(s).not.toContain("onDismiss=");
      expect(s).not.toContain("onHide");
    }
  });

  test("the durable question card's Dismiss is a DECISION sent to the server", () => {
    const s = src("ChatInteractionCards.svelte");
    expect(s).toContain("<QuestionCard");
    expect(s).toContain('onDismiss={() => void send(p, "dismiss")}');
    expect(s).not.toContain("onHide");
  });

  test("the live question card's Dismiss only hides the card", () => {
    const s = src("ChatLiveInteraction.svelte");
    expect(s).toContain("<QuestionCard");
    expect(s).toContain("onHide={() => (dismissed = true)}");
    expect(s).not.toContain("onDismiss");
  });
});

describe("no generic card, list or section logic is left in Cortex", () => {
  const cards = ["ChatApprovalCards.svelte", "ChatLiveApproval.svelte", "ChatInteractionCards.svelte", "ChatLiveInteraction.svelte"].map(src).join("\n");

  test("the card adapters hold no view-model rules (rows, reply control, form coercion, deny-reason trimming)", () => {
    for (const rule of ["approvalArgRows", "replyControl", "formValue", "formFields", "choiceOptions", "approvalCardMode"]) expect(cards).not.toContain(rule);
  });

  test("the list and section shells are the package's", () => {
    expect(src("AdditionalRootsField.svelte")).toContain("ListField");
    expect(src("ListField.svelte")).toContain("PackageListField");
    expect(src("agent-config/ConfigSection.svelte")).toContain("ConfigSection as Section");
    expect(src("settings/SettingsRow.svelte")).toContain("FieldRow");
  });
});
