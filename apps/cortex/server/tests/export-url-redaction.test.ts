// Run: bun run repo test apps/cortex/server/tests/export-url-redaction.test.ts
//
// Cortex writes `{{secret.URL_SECRET}}` where the framework's `redactUrlSecrets` finds a secret in a URL, and
// walks the places Cortex holds one. The rule is the framework's (pinned in packages/runtime/tests/seam-url-secrets.test.ts);
// these pin that Cortex uses it and what that means for the shapes Cortex used to treat differently.
import { describe, expect, it } from "bun:test";
import { redactExportParams, redactUrlSecrets, redactUrlSecretsDeep, URL_SECRET_PLACEHOLDER as P } from "../services/export-url-redaction.js";

describe("redactUrlSecrets (framework rule, Cortex placeholder)", () => {
  it("replaces a key-shaped path segment, a webhook's tail, and keeps the rest of the URL", () => {
    expect(redactUrlSecrets("https://host/v1/sk-abc123/mcp")).toEqual({ value: `https://host/v1/${P}/mcp`, redacted: true });
    expect(redactUrlSecrets("https://hooks.example.com/services/T000/B000/XXXXwebhooksecretYYYY").value).toBe(`https://hooks.example.com/services/T000/B000/${P}`);
    expect(redactUrlSecrets("https://discord.com/api/webhooks/123/abcDEF").value).toBe(`https://discord.com/api/webhooks/${P}/${P}`);
  });

  it("keeps a {{name}} template placeholder in the path literal (not %7B%7B-encoded) beside a redacted secret", () => {
    expect(redactUrlSecrets("https://h/{{project}}/key/abc").value).toBe(`https://h/{{project}}/key/${P}`);
    expect(redactUrlSecrets("https://h/{{secret.A}}/v1/sk-abc123/mcp").value).toBe(`https://h/{{secret.A}}/v1/${P}/mcp`);
    expect(redactUrlSecrets("https://h/{{project}}/mcp")).toEqual({ value: "https://h/{{project}}/mcp", redacted: false });
  });

  it("removes userinfo and credential query values, keeping other parameters", () => {
    expect(redactUrlSecrets("https://user:pw@host/mcp?api_key=zzz&x=1#f").value).toBe(`https://host/mcp?api_key=${P}&x=1#f`);
  });

  it("leaves ordinary URLs, ids, git commit URLs and non-URLs alone", () => {
    for (const s of [
      "https://mcp.example.com/mcp",
      "https://host/v1/mcp?stream=1",
      "https://docs.example.com/guides/api-reference-for-the-whole-platform-here",
      `https://github.com/o/r/blob/${"a1b2c3d4".repeat(5)}/README.md`,
      "https://api.notion.com/v1/pages/59833787-2cf9-4fdf-8782-e53db20768a5",
      "/home/me/workspace",
      "~/Downloads",
      "plain text with sk-abc123 inside",
    ]) {
      expect(redactUrlSecrets(s)).toEqual({ value: s, redacted: false });
    }
  });

  it("fails closed after a credential word (any shape, even a plain word), keeps the transport name and dated slugs", () => {
    const leak = redactUrlSecrets("https://host/api/token/abcdef/sse");
    expect(leak.redacted).toBe(true);
    expect(leak.value).not.toContain("abcdef");
    expect(leak.value).toEndWith("/sse");
    expect(redactUrlSecrets("https://host/blog/release-notes-2024-01-15").redacted).toBe(false);
  });
});

describe("redactUrlSecretsDeep", () => {
  it("rebuilds nested config without mutating the input and counts changes", () => {
    const input = { a: [{ remoteUrl: "https://h/sk-abc123" }], b: "https://h/ok", n: 1 };
    const out = redactUrlSecretsDeep(input);
    expect(out).toEqual({ value: { a: [{ remoteUrl: `https://h/${P}` }], b: "https://h/ok", n: 1 }, count: 1 });
    expect(input.a[0]!.remoteUrl).toBe("https://h/sk-abc123");
  });
});

describe("redactExportParams", () => {
  it("replaces the MCP endpoint, remote agent URL and document source, and names each place without the secret", () => {
    const { params, notes } = redactExportParams({
      provider: "test",
      mcpConfigs: [{ name: "remote", transport: "streamable-http", endpoint: "https://m/v1/sk-abc123/mcp" }],
      agentTools: [{ kind: "remote", toolName: "notify", remoteUrl: "https://h/hook/ghp_abcdef123456" }],
      documents: [{ source: "https://d/x/token/abcdef1" }],
    });
    expect(JSON.stringify(params)).not.toMatch(/sk-abc123|ghp_abcdef123456|abcdef1"/);
    expect(notes.map((n) => n.call)).toEqual(["withMCP", "withRemoteAgent", "withDocuments"]);
    expect(JSON.stringify(notes)).not.toContain("sk-abc123");
  });

  it("params with no URL secret come back unchanged, with no notes", () => {
    const p = { provider: "test", mcpConfigs: [{ name: "r", transport: "streamable-http" as const, endpoint: "https://m/mcp" }] };
    const r = redactExportParams(p);
    expect(r.params).toEqual(p);
    expect(r.notes).toEqual([]);
  });
});
