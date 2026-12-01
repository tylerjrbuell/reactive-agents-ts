/** Rendered-component pins for the Svelte blocks: SSR render under bun, no DOM. */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { htmlSnippet, htmlSnippetOf, registerSvelteLoader, renderToHtml } from "./render.js";

registerSvelteLoader();
const { ContinueStopped, ControlButton, RaIcon } = await import("../src/components/index.js");

const ctl = (props: Record<string, unknown>): string => renderToHtml(ControlButton, { kind: "stop", onclick: () => {}, ...props } as never);
const card = (kind: string, props: Record<string, unknown> = {}): string =>
  renderToHtml(ContinueStopped, {
    kind,
    stop: { kind, reason: "x", toolsDone: [], unfinished: [], iteration: 3 },
    onContinue: () => {},
    ...props,
  } as never);
const actions = (html: string): string[] => [...html.matchAll(/data-action="([a-z-]+)"/g)].map((m) => m[1] ?? "");

describe("ContinueStopped offers the flow that fits why the run stopped", () => {
  test("paused: Resume only, no iteration count, no failure framing", () => {
    const html = card("user-paused", { onRetry: () => {} });
    expect(actions(html)).toEqual(["resume"]);
    expect(html).not.toMatch(/iterations|More steps|Adjust/);
  });
  test("stopped: Continue and Retry", () => {
    expect(actions(card("user-stopped", { onRetry: () => {} }))).toEqual(["continue", "retry"]);
  });
  test("budget: Retry then Adjust; the iteration field is not shown until Adjust opens", () => {
    const html = card("budget", { onRetry: () => {} });
    expect(actions(html)).toEqual(["retry", "adjust"]);
    expect(html).not.toContain("More iterations");
  });
  test("a host that cannot retry: the same-run action leads", () => {
    expect(actions(card("budget"))).toEqual(["continue", "adjust"]);
  });
  test("busy swaps the buttons for the status line; an error shows as an alert", () => {
    const busy = card("user-stopped", { busy: true });
    expect(actions(busy)).toEqual([]);
    expect(busy).toContain("Continuing the run…");
    const err = card("user-stopped", { error: "Send a new message instead." });
    expect(err).toContain('role="alert"');
    expect(err).toContain("Send a new message instead.");
  });
});

describe("ContinueStopped content and customization", () => {
  test("'Left to do' is a list with trailing periods stripped, capped at 5 plus 'and N more'", () => {
    const unfinished = ["Check pager settings (on-call).", "Retrieve the rota.", "Draft the summary", "Send it.", "File the ticket.", "Archive.", "Close out."];
    const html = card("user-stopped", { stop: { kind: "user-stopped", reason: "user", toolsDone: [], unfinished, iteration: 3 } });
    const items = [...html.matchAll(/<li>([^<]*)<\/li>/g)].map((m) => m[1]);
    expect(items).toEqual(["Check pager settings (on-call)", "Retrieve the rota", "Draft the summary", "Send it", "File the ticket", "and 2 more"]);
  });

  test("the header snippet replaces the chip and headline; the actions snippet replaces the button row", () => {
    const html = card("user-stopped", {
      header: htmlSnippetOf((h: { headline: string }) => `<h4 id="custom-head">${h.headline}</h4>`),
      actions: htmlSnippetOf((a: { offer: { primary: { id: string } } }) => `<div id="custom-acts">${a.offer.primary.id}</div>`),
    });
    expect(html).toContain('id="custom-head"');
    expect(html).toContain("You stopped this run");
    expect(html).not.toContain("data-ra-status");
    expect(html).toContain('<div id="custom-acts">continue</div>');
    expect(actions(html)).toEqual([]);
  });

  test("icons resolve by id: the built-in set, an icons registry, or the icon snippet", () => {
    expect(card("user-stopped")).toContain('data-ra-icon="play"');
    const registry = card("user-stopped", { icons: { play: '<circle id="mine" cx="12" cy="12" r="4"/>' } });
    expect(registry).toContain('id="mine"');
    const snippet = card("user-stopped", { icon: htmlSnippetOf((id: string) => `<i data-custom-icon="${id}"></i>`) });
    expect(snippet).toContain('data-custom-icon="play"');
    expect(snippet).not.toContain("data-ra-icon");
  });
});

describe("ControlButton: pending text and disabled repeat", () => {
  test("idle reads its own name and is live", () => {
    for (const [kind, text] of [["pause", "Pause"], ["stop", "Stop"], ["terminate", "Terminate"]] as const) {
      const html = ctl({ kind });
      expect(html).toContain(text);
      expect(html).not.toContain("disabled");
      expect(html).toContain(`data-ra-control="${kind}"`);
    }
  });

  test("pending says Pausing… / Stopping… / Terminating…, is busy and refuses a repeat click", () => {
    for (const [kind, text] of [["pause", "Pausing…"], ["stop", "Stopping…"], ["terminate", "Terminating…"]] as const) {
      const html = ctl({ kind, pending: kind });
      expect(html).toContain(text);
      expect(html).toContain("disabled");
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain('data-pending="true"');
    }
  });

  test("Stop and Terminate stay live while a Pause is pending (the escalations); Pause is off", () => {
    expect(ctl({ kind: "stop", pending: "pause" })).not.toContain("disabled");
    expect(ctl({ kind: "terminate", pending: "pause" })).not.toContain("disabled");
    expect(ctl({ kind: "pause", pending: "stop" })).toContain("disabled");
    expect(ctl({ kind: "stop", pending: "pause" })).not.toContain("Stopping…");
  });

  test("iconOnly shows no text while idle, but the pending text still shows; label overrides the idle text", () => {
    const idle = ctl({ kind: "pause", iconOnly: true, "aria-label": "Pause reply" });
    expect(idle).toContain('aria-label="Pause reply"');
    expect(idle).not.toContain(">Pause<");
    expect(ctl({ kind: "pause", iconOnly: true, pending: "pause" })).toContain("Pausing…");
    expect(ctl({ kind: "stop", label: "Halt" })).toContain("Halt");
  });

  test("the escalation slot renders only while this control is pending", () => {
    const escalation = htmlSnippet('<span id="esc">Terminate now</span>');
    expect(ctl({ kind: "stop", escalation })).not.toContain('id="esc"');
    expect(ctl({ kind: "stop", pending: "stop", escalation })).toContain('id="esc"');
  });

  test("pending shows the clock icon from the built-in set", () => {
    expect(ctl({ kind: "pause", pending: "pause" })).toContain('data-ra-icon="clock"');
    expect(ctl({ kind: "pause" })).toContain('data-ra-icon="pause"');
  });
});

describe("RaIcon", () => {
  test("an unknown id renders nothing", () => {
    expect(renderToHtml(RaIcon, { name: "no-such-icon" })).not.toContain("<svg");
  });
});

describe("styles.css documents every --ra-* variable the components read", () => {
  const dir = join(import.meta.dir, "../src/components");
  const css = readFileSync(join(dir, "styles.css"), "utf8");
  const defined = new Set([...css.matchAll(/^\s*(--ra-[a-z-]+):/gm)].map((m) => m[1]));
  const used = new Set(
    readdirSync(dir)
      .filter((f) => f.endsWith(".svelte"))
      .flatMap((f) => [...readFileSync(join(dir, f), "utf8").matchAll(/var\((--ra-[a-z-]+)\)/g)].map((m) => m[1])),
  );

  test("every variable a component reads has a default", () => {
    expect([...used].filter((v) => !defined.has(v))).toEqual([]);
  });

  test("every default is documented in the header comment, and dark mode overrides the colours", () => {
    const header = css.slice(0, css.indexOf("*/"));
    expect([...defined].filter((v) => !header.includes(v))).toEqual([]);
    expect(css).toContain('[data-ra-theme="dark"]');
  });
});
