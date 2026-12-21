// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/AutonomicCreateCard.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { AutonomicCreateProposal } from "../../chat-inline-cards.js";

const file = join(import.meta.dir, "AutonomicCreateCard.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

const sampleProposal: AutonomicCreateProposal = {
  id: "daily-pr-triage",
  name: "Daily PR Triage",
  description: "Reviews open PRs every weekday morning and flags risky diffs.",
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  toolPosture: "read-only",
  triggerMode: "schedule",
  schedule: "0 9 * * 1-5",
  askBeforeRiskyTools: true,
};

describe("AutonomicCreateCard", () => {
  test("renders proposed state with name, goal, model, posture badge, trigger, approvals, and actions", async () => {
    const html = markup(await renderComponent(file, { proposal: sampleProposal }));
    expect(html).toContain('data-testid="autonomic-create-card"');
    expect(html).toContain('data-status="proposed"');
    expect(html).toContain("Daily PR Triage");
    expect(html).toContain("Reviews open PRs every weekday morning");
    expect(html).toContain("anthropic / claude-sonnet-4-5");
    expect(html).toContain("Read-only");
    expect(html).toContain("0 9 * * 1-5");
    expect(html).toContain("Ask before risky tools");
    expect(html).toContain('data-testid="autonomic-card-create-btn"');
    expect(html).toContain("Create");
    expect(html).toContain('data-testid="autonomic-card-edit-btn"');
    expect(html).toContain("Edit");
    expect(html).toContain('data-testid="autonomic-card-dismiss-btn"');
    expect(html).toContain("Dismiss");
  });

  test("renders creating state with disabled controls and aria-busy", async () => {
    const html = markup(
      await renderComponent(file, { proposal: sampleProposal, initialStatus: "creating" }),
    );
    expect(html).toContain('data-status="creating"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Creating…");
  });

  test("renders created state with Created — Open in Autonomics link", async () => {
    const html = markup(
      await renderComponent(file, {
        proposal: sampleProposal,
        initialStatus: "created",
        createdIdOverride: "daily-pr-triage",
      }),
    );
    expect(html).toContain('data-status="created"');
    expect(html).toContain("Created — Open in Autonomics →");
    expect(html).toContain('href="/autonomics?agentId=daily-pr-triage"');
    expect(html).not.toContain('data-testid="autonomic-card-create-btn"');
  });

  test("renders error state with alert message and Retry label", async () => {
    const html = markup(
      await renderComponent(file, {
        proposal: sampleProposal,
        initialStatus: "error",
        initialError: "Autonomic id already exists.",
      }),
    );
    expect(html).toContain('data-status="error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("Autonomic id already exists.");
    expect(html).toContain("Retry");
  });

  test("renders dismissed state as a compact row with Undo", async () => {
    const html = markup(
      await renderComponent(file, { proposal: sampleProposal, initialStatus: "dismissed" }),
    );
    expect(html).toContain('data-status="dismissed"');
    expect(html).toContain("Dismissed");
    expect(html).toContain('data-testid="autonomic-card-undo"');
  });
});
