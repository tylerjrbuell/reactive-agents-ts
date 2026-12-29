// Run: bun run repo test apps/cortex/ui/src/lib/components/WorkspaceTrustModal.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";

const modalFile = join(import.meta.dir, "WorkspaceTrustModal.svelte");
const HINT = ".rax/mcp.json: Expected property name or '}' in JSON at position 2";

const baseStatus = (extra: Record<string, unknown> = {}) => ({
  canonicalPath: "/work/repo",
  isHomeDirectory: false,
  trusted: false,
  persistence: "untrusted" as const,
  hasProjectMcp: true,
  projectMcpServers: [],
  ...extra,
});
const props = (status: Record<string, unknown>) => ({
  status,
  onAccept: () => {},
  onDecline: () => {},
});

describe("WorkspaceTrustModal .rax/mcp.json parse hint", () => {
  it("renders a one-line hint with title tooltip and an accessible Copy button", async () => {
    const html = await renderComponent(modalFile, props(baseStatus({ projectMcpParseError: HINT })));
    expect(html).toContain('data-testid="workspace-trust-mcp-parse-error"');
    expect(html).toContain(HINT);
    // Full text rides the themed tooltip action (native title= is banned repo-wide).
    expect(readFileSync(modalFile, "utf8")).toContain("use:tooltip={status.projectMcpParseError}");
    expect(html).toContain('data-testid="workspace-trust-mcp-parse-error-copy"');
    expect(html).toContain('aria-label="Copy .rax/mcp.json parse error"');
  }, 15000);

  it("omits the hint when no parse error is present", async () => {
    const html = await renderComponent(modalFile, props(baseStatus()));
    expect(html).not.toContain("workspace-trust-mcp-parse-error");
    expect(html).toContain('data-testid="workspace-trust-mcp-fallback"');
  }, 15000);

  it("copies the exact error text through the shared clipboard helper", () => {
    const src = readFileSync(modalFile, "utf8");
    expect(src).toContain("copyTextToClipboard(");
    expect(src).toContain("const text = status.projectMcpParseError;");
  });
});
