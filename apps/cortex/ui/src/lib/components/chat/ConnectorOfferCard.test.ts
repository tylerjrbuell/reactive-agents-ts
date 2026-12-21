// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/ConnectorOfferCard.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { ConnectorOfferProposal } from "../../chat-inline-cards.js";

const file = join(import.meta.dir, "ConnectorOfferCard.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

const sampleOffer: ConnectorOfferProposal = {
  serverId: "srv-notion",
  name: "notion",
  transport: "streamable-http",
  status: "disabled",
  toolCount: 12,
  reason: "Required to search workspace pages for this turn.",
};

describe("ConnectorOfferCard", () => {
  test("renders disabled connector offer with name, transport, status pill, cached tool count, and actions", async () => {
    const html = markup(await renderComponent(file, { offer: sampleOffer }));
    expect(html).toContain('data-testid="connector-offer-card"');
    expect(html).toContain('data-status="disabled"');
    expect(html).toContain("notion");
    expect(html).toContain("HTTP");
    expect(html).toContain("Disabled");
    expect(html).toContain("12 cached tools");
    expect(html).toContain('data-testid="connector-card-enable-btn"');
    expect(html).toContain("Enable &amp; Connect");
    expect(html).toContain('data-testid="connector-card-configure-btn"');
    expect(html).toContain('href="/lab#tools"');
    expect(html).toContain('data-testid="connector-card-skip-btn"');
    expect(html).toContain("Skip");
  });

  test("renders not-connected and needs-sign-in status pills cleanly", async () => {
    const notConn = markup(
      await renderComponent(file, {
        offer: { name: "github", transport: "stdio", status: "not-connected", toolCount: 0 },
      }),
    );
    expect(notConn).toContain("Not connected");
    expect(notConn).toContain("stdio");
    expect(notConn).toContain("No cached tools");

    const needsAuth = markup(
      await renderComponent(file, {
        offer: { name: "slack", transport: "sse", status: "needs-sign-in", toolCount: 5 },
      }),
    );
    expect(needsAuth).toContain("Needs sign-in");
    expect(needsAuth).toContain("SSE");
    expect(needsAuth).toContain("5 cached tools");
  });

  test("renders connecting, connected, error, and skipped states cleanly", async () => {
    const connecting = markup(
      await renderComponent(file, { offer: sampleOffer, initialStatus: "connecting" }),
    );
    expect(connecting).toContain('aria-busy="true"');
    expect(connecting).toContain("Connecting…");

    const connected = markup(
      await renderComponent(file, { offer: sampleOffer, initialStatus: "connected" }),
    );
    expect(connected).toContain('data-status="connected"');
    expect(connected).toContain("Connected");
    expect(connected).not.toContain('data-testid="connector-card-enable-btn"');

    const errored = markup(
      await renderComponent(file, {
        offer: sampleOffer,
        initialStatus: "error",
        initialError: "Connection timed out.",
      }),
    );
    expect(errored).toContain('role="alert"');
    expect(errored).toContain("Connection timed out.");

    const skipped = markup(
      await renderComponent(file, { offer: sampleOffer, initialStatus: "skipped" }),
    );
    expect(skipped).toContain('data-status="skipped"');
    expect(skipped).toContain("Skipped");
    expect(skipped).toContain('data-testid="connector-card-undo"');
  });
});
