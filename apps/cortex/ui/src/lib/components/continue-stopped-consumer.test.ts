/**
 * Consumer pin: Cortex draws the stop card and the run controls with the blocks of
 * `@reactive-agents/svelte/components` (read from the package's built `dist`). The block's own
 * cases live in `packages/svelte/tests/components.test.ts`; this proves the published entry point
 * resolves and renders what Cortex's chat and Runs rely on.
 */
import { describe, expect, test } from "bun:test";
import { render } from "svelte/server";
import type { Component } from "svelte";
import { registerSvelteLoader } from "./kit/test-render.js";

registerSvelteLoader();
const { ContinueStopped, ControlButton } = await import("@reactive-agents/svelte/components");

const html = <P extends object>(c: Component<P>, props: NoInfer<P>): string => render(c, { props }).body;
const actions = (h: string): string[] => [...h.matchAll(/data-action="([a-z]+)"/g)].map((m) => m[1] ?? "");

describe("Cortex consumes ContinueStopped from @reactive-agents/svelte", () => {
  const card = (kind: string, onRetry?: () => void): string =>
    html(ContinueStopped, { kind: kind as "loop", stop: { kind: kind as "loop", reason: "x", toolsDone: [], unfinished: [], iteration: 3 }, onContinue: () => {}, ...(onRetry ? { onRetry } : {}) });

  test("paused: Resume only; stopped: Continue and Retry; budget: Retry then Adjust; Runs page (no Retry): Continue leads", () => {
    expect(actions(card("user-paused", () => {}))).toEqual(["resume"]);
    expect(actions(card("user-stopped", () => {}))).toEqual(["continue", "retry"]);
    expect(actions(card("budget", () => {}))).toEqual(["retry", "adjust"]);
    expect(actions(card("budget"))).toEqual(["continue", "adjust"]);
  });

  test("'Left to do' is a list with trailing periods stripped, capped at 5 plus 'and N more'", () => {
    const unfinished = ["Check pager settings (on-call).", "Retrieve the rota.", "Draft the summary", "Send it.", "File the ticket.", "Archive.", "Close out."];
    const out = html(ContinueStopped, { kind: "user-stopped", stop: { kind: "user-stopped", reason: "user", toolsDone: [], unfinished, iteration: 3 }, onContinue: () => {} });
    const items = [...out.matchAll(/<li>([^<]*)<\/li>/g)].map((m) => m[1]);
    expect(items).toEqual(["Check pager settings (on-call)", "Retrieve the rota", "Draft the summary", "Send it", "File the ticket", "and 2 more"]);
  });
});

describe("Cortex consumes ControlButton from @reactive-agents/svelte", () => {
  test("a pending Stop reads Stopping… and is off; Terminate stays live while a Pause is pending", () => {
    const stopping = html(ControlButton, { kind: "stop", pending: "stop", onclick: () => {} });
    expect(stopping).toContain("Stopping…");
    expect(stopping).toContain("disabled");
    expect(html(ControlButton, { kind: "terminate", pending: "pause", onclick: () => {} })).not.toContain("disabled");
  });
});
