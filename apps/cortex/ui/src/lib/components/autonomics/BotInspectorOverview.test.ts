/** Null/empty-prop safety tests for `BotInspectorOverview` and `BotRightPaneBody`. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const overviewFile = join(import.meta.dir, "BotInspectorOverview.svelte");
const rightPaneFile = join(import.meta.dir, "BotRightPaneBody.svelte");

const noop = () => undefined;

describe("BotInspectorOverview null-safety", () => {
  test("renders safely without crashing when context is null or undefined", async () => {
    const htmlNull = await renderComponent(overviewFile, {
      context: null,
      onInspectRun: noop,
      onInspectDelegation: noop,
    });
    expect(htmlNull).toContain('data-testid="bot-inspector-overview"');

    const htmlUndef = await renderComponent(overviewFile, {
      context: undefined,
      onInspectRun: noop,
      onInspectDelegation: noop,
    });
    expect(htmlUndef).toContain('data-testid="bot-inspector-overview"');
  });

  test("renders safely without crashing when context.entry or arrays are null/undefined", async () => {
    const html = await renderComponent(overviewFile, {
      context: {
        botId: "bot-1",
        botName: "Bot 1",
        entry: null,
        allEntries: [],
        autonomousRuns: null,
        delegationBatches: null,
        pendingGates: null,
        pendingWaits: null,
        workItems: null,
        triggers: null,
        firings: null,
        triggersBusyById: {},
        autonomicNames: {},
        workItemVersions: {},
        busy: false,
        onNotice: noop,
        onDelete: noop,
      },
      onInspectRun: noop,
      onInspectDelegation: noop,
    });
    expect(html).toContain('data-testid="bot-inspector-overview"');
  });
});

describe("BotRightPaneBody null-safety", () => {
  test("renders safely across all tabs when context is null", async () => {
    for (const tab of ["home", "settings", "triggers", "team"] as const) {
      const html = await renderComponent(rightPaneFile, {
        tab,
        context: null,
        onInspectRun: noop,
        onInspectDelegation: noop,
        onSwitchTab: noop,
      });
      expect(html).toBeTypeOf("string");
    }
  });
});
