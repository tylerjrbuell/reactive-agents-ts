// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/ChatPolish.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const errorBannerFile = join(import.meta.dir, "ChatErrorBanner.svelte");
const runFailedFile = join(import.meta.dir, "..", "ChatRunFailedNote.svelte");
const meterFile = join(import.meta.dir, "..", "ChatContextMeter.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

describe("ChatErrorBanner", () => {
  test("sanitizes secrets and multiline stack traces via runErrorLine", async () => {
    const html = markup(
      await renderComponent(errorBannerFile, {
        error: "401 bad key sk-ant-api03-SECRETTOKEN12345\n    at stack (foo.ts:1)",
      }),
    );
    expect(html).not.toContain("SECRETTOKEN12345");
    expect(html).not.toContain("at stack");
    expect(html).toContain("[redacted]");
  });

  test("renders Dismiss button when onDismiss is provided and omits it when absent", async () => {
    const withoutDismiss = markup(await renderComponent(errorBannerFile, { error: "Boom" }));
    expect(withoutDismiss).not.toContain('data-testid="chat-error-dismiss"');

    const withDismiss = markup(
      await renderComponent(errorBannerFile, {
        error: "Boom",
        onRetry: () => {},
        onDismiss: () => {},
      }),
    );
    expect(withDismiss).toContain("Retry");
    expect(withDismiss).toContain('data-testid="chat-error-dismiss"');
  });
});

describe("ChatRunFailedNote Ollama hints", () => {
  test("renders actionable hint for Ollama malformed tool-arg JSON", async () => {
    const html = markup(
      await renderComponent(runFailedFile, {
        error: "ollama call failed: 500 error parsing tool call: invalid character 'x'",
      }),
    );
    expect(html).toContain('data-testid="chat-run-error-hint"');
    expect(html).toContain('data-hint-kind="ollama-tool-json"');
    expect(html).toMatch(/malformed JSON/i);
  });

  test("renders actionable hint for unreachable Ollama server", async () => {
    const html = markup(
      await renderComponent(runFailedFile, {
        error: "ollama request failed: fetch failed (ECONNREFUSED 127.0.0.1:11434)",
      }),
    );
    expect(html).toContain('data-hint-kind="ollama-unreachable"');
    expect(html).toContain("ollama serve");
    expect(html).toContain("/settings#providers");
  });

  test("renders actionable hint for missing local Ollama model", async () => {
    const html = markup(
      await renderComponent(runFailedFile, {
        error: "ollama request failed: 404 model 'llama3.2:latest' not found",
      }),
    );
    expect(html).toContain('data-hint-kind="ollama-model-missing"');
    expect(html).toContain("ollama pull llama3.2:latest");
  });
});

describe("ChatContextMeter one-click Compact action", () => {
  const highCtx = { tokensUsed: 108_000, windowTokens: 128_000, utilizationPct: 84, level: "high" as const };
  const lowCtx = { tokensUsed: 12_000, windowTokens: 128_000, utilizationPct: 9, level: "low" as const };

  test("shows one-click Compact button when context is filling and onCompact is wired", async () => {
    const html = markup(
      await renderComponent(meterFile, {
        context: highCtx,
        sessionTokens: 108_000,
        sessionCost: 0.12,
        onCompact: () => {},
      }),
    );
    expect(html).toContain('data-testid="context-meter-compact"');
    expect(html).toContain("Compact");
  });

  test("shows disabled Compacting… state while compacting", async () => {
    const html = markup(
      await renderComponent(meterFile, {
        context: highCtx,
        sessionTokens: 108_000,
        sessionCost: 0.12,
        onCompact: () => {},
        compacting: true,
      }),
    );
    expect(html).toContain('data-testid="context-meter-compact"');
    expect(html).toContain("Compacting…");
    expect(html).toContain("disabled");
  });

  test("hides Compact button when context is low, unconfirmed, or onCompact is omitted", async () => {
    const lowHtml = markup(
      await renderComponent(meterFile, {
        context: lowCtx,
        sessionTokens: 12_000,
        sessionCost: 0.01,
        onCompact: () => {},
      }),
    );
    expect(lowHtml).not.toContain('data-testid="context-meter-compact"');

    const guessedHtml = markup(
      await renderComponent(meterFile, {
        context: { ...highCtx, windowEstimated: true },
        sessionTokens: 108_000,
        sessionCost: 0,
        onCompact: () => {},
      }),
    );
    expect(guessedHtml).not.toContain('data-testid="context-meter-compact"');

    const noHandlerHtml = markup(
      await renderComponent(meterFile, {
        context: highCtx,
        sessionTokens: 108_000,
        sessionCost: 0.12,
      }),
    );
    expect(noHandlerHtml).not.toContain('data-testid="context-meter-compact"');
  });
});

describe("ChatContextMeter popover auto-close and hover suppression", () => {
  test("closes immediately on Context tab click, Escape, and outside click, and suppresses hover/focus reopen until pointer leaves", async () => {
    const mod = await import("../../context-meter-view.js");
    expect(typeof mod.reduceContextMeterPopover).toBe("function");
    expect(typeof mod.isContextMeterPopoverOpen).toBe("function");

    const reduce = mod.reduceContextMeterPopover;
    const isOpen = mod.isContextMeterPopoverOpen;

    // 1. Open on hover, click "Context tab" (action) -> closes and stays closed on focus/hover until mouseleave
    let s = mod.initialContextMeterPopoverState();
    s = reduce(s, "mouseenter");
    expect(isOpen(s)).toBe(true);
    s = reduce(s, "action");
    expect(isOpen(s)).toBe(false);
    s = reduce(s, "focus");
    expect(isOpen(s)).toBe(false);
    s = reduce(s, "mouseleave");
    expect(isOpen(s)).toBe(false);
    s = reduce(s, "mouseenter");
    expect(isOpen(s)).toBe(true);

    // 2. Escape while hovered -> closes and stays closed until mouseleave or explicit trigger click
    s = reduce(s, "escape");
    expect(isOpen(s)).toBe(false);
    s = reduce(s, "focus");
    expect(isOpen(s)).toBe(false);
    s = reduce(s, "trigger-click");
    expect(isOpen(s)).toBe(true);

    // 3. Outside click while hovered + pinned -> closes immediately (clears both pinned and hover)
    s = reduce(s, "mouseenter");
    expect(isOpen(s)).toBe(true);
    s = reduce(s, "outside-click");
    expect(isOpen(s)).toBe(false);
    // Keyboard focus still works after outside click
    s = reduce(s, "focus");
    expect(isOpen(s)).toBe(true);
  });

  test("ChatContextMeter wires window onclick, Escape, Context tab action, and active-element blur to popover reducer", async () => {
    const source = await Bun.file(meterFile).text();
    expect(source).toContain("reduceContextMeterPopover");
    expect(source).toContain("isContextMeterPopoverOpen");
    expect(source).not.toContain("<svelte:window onclick={() => (pinned = false)}");
    expect(source).toContain('"outside-click"');
    expect(source).toContain('"escape"');
    expect(source).toContain('"action"');
    expect(source).toContain(".blur()");
  });

  test("dismisses popover on focusout when relatedTarget leaves wrapper without breaking internal focus or click-pin", async () => {
    const mod = await import("../../context-meter-view.js");
    expect(typeof mod.shouldDismissOnFocusOut).toBe("function");

    const reduce = mod.reduceContextMeterPopover;
    const isOpen = mod.isContextMeterPopoverOpen;

    // Pinned via trigger click, then focusout moves outside -> dismisses cleanly
    let s = mod.initialContextMeterPopoverState();
    s = reduce(s, "trigger-click");
    expect(isOpen(s)).toBe(true);
    s = reduce(s, "focusout");
    expect(isOpen(s)).toBe(false);
    // Hover and focus still work normally afterwards
    s = reduce(s, "focus");
    expect(isOpen(s)).toBe(true);
    s = reduce(s, "focusout");
    expect(isOpen(s)).toBe(false);
    s = reduce(s, "mouseenter");
    expect(isOpen(s)).toBe(true);

    // shouldDismissOnFocusOut helper: outside node -> true, inside node -> false, null -> false
    const insideNode = { id: "inside" } as unknown as Node;
    const outsideNode = { id: "outside" } as unknown as Node;
    const wrap = { contains: (n: Node | null) => n === insideNode };
    expect(mod.shouldDismissOnFocusOut(wrap, outsideNode)).toBe(true);
    expect(mod.shouldDismissOnFocusOut(wrap, insideNode)).toBe(false);
    expect(mod.shouldDismissOnFocusOut(wrap, null)).toBe(false);
    expect(mod.shouldDismissOnFocusOut(null, outsideNode)).toBe(false);

    // ChatContextMeter wires onfocusout on wrapEl using shouldDismissOnFocusOut
    const source = await Bun.file(meterFile).text();
    expect(source).toContain("onfocusout=");
    expect(source).toContain("shouldDismissOnFocusOut");
    expect(source).toContain('"focusout"');
  });
});
