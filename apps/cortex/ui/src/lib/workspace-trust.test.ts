import { describe, expect, it } from "bun:test";
import {
  HOME_FOLDER_TRUST_NOTICE,
  WORKSPACE_TRUST_TARGET,
  checkWorkspaceTrustApi,
  copyTextToClipboard,
  grantWorkspaceTrustApi,
  isWorkspaceTrustGrantWire,
  partitionWorkspaceTrustGrants,
  revokeWorkspaceTrustApi,
  withoutGrant,
  workspaceTrustPersistenceLabel,
} from "./workspace-trust.js";
import type { TrustGrantWire } from "./trust-rules.js";

const makeGrant = (overrides: Partial<TrustGrantWire> = {}): TrustGrantWire => ({
  id: "01TEST",
  scope: "workspace",
  scopeOwnerId: "workspace",
  workspaceRoot: "/Users/alice/repo",
  target: WORKSPACE_TRUST_TARGET,
  createdAt: 1_700_000_000_000,
  callsUsed: 0,
  costUsed: 0,
  ...overrides,
});

describe("Cortex UI workspace-trust helpers (Item 355)", () => {
  it("partitions workspace trust grants from general scoped trust rules", () => {
    const ws = makeGrant({ id: "ws-1", target: WORKSPACE_TRUST_TARGET });
    const rule = makeGrant({ id: "rule-1", target: "shell:bun test" });
    const { workspaces, rules } = partitionWorkspaceTrustGrants([ws, rule]);

    expect(isWorkspaceTrustGrantWire(ws)).toBe(true);
    expect(isWorkspaceTrustGrantWire(rule)).toBe(false);
    expect(workspaces.map((g) => g.id)).toEqual(["ws-1"]);
    expect(rules.map((g) => g.id)).toEqual(["rule-1"]);
  });

  it("formats persistence labels for persistent vs session-only workspace grants", () => {
    expect(workspaceTrustPersistenceLabel({ scope: "workspace" })).toBe("Trusted");
    expect(workspaceTrustPersistenceLabel({ scope: "session" })).toBe("Session only");
    expect(workspaceTrustPersistenceLabel({ scope: "workspace", ephemeral: true })).toBe("Session only");
  });

  it("withoutGrant drops one grant and keeps the rest (empty and mixed lists)", () => {
    const a = makeGrant({ id: "a", scope: "session", ephemeral: true });
    const b = makeGrant({ id: "b" });
    expect(withoutGrant([a, b], "a").map((g) => g.id)).toEqual(["b"]);
    expect(withoutGrant([a], "a")).toEqual([]);
    expect(withoutGrant([], "a")).toEqual([]);
    expect(withoutGrant([b], "zzz")).toEqual([b]);
  });

  it("calls /api/trust/workspaces/check, POST /api/trust/workspaces, and DELETE /api/trust/workspaces", async () => {
    const calls: string[] = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      calls.push(`${init?.method ?? "GET"} ${u}`);
      if (u.includes("/workspaces/check")) {
        return new Response(
          JSON.stringify({
            canonicalPath: "/home/alice",
            isHomeDirectory: true,
            trusted: false,
            persistence: "untrusted",
            notice: HOME_FOLDER_TRUST_NOTICE,
            hasProjectMcp: false,
            projectMcpServers: [],
          }),
          { status: 200 },
        );
      }
      if ((init?.method ?? "GET") === "POST") {
        const grant = makeGrant({ scope: "session", workspaceRoot: "/home/alice" });
        return new Response(
          JSON.stringify({
            grant,
            status: {
              canonicalPath: "/home/alice",
              isHomeDirectory: true,
              trusted: true,
              persistence: "session-only",
              notice: HOME_FOLDER_TRUST_NOTICE,
              hasProjectMcp: false,
              projectMcpServers: [],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ revoked: true, revokedIds: ["01TEST"] }), { status: 200 });
    }) as typeof fetch;

    const checked = await checkWorkspaceTrustApi("/home/alice", "sess-1", mockFetch);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.status.isHomeDirectory).toBe(true);
      expect(checked.status.notice).toBe(HOME_FOLDER_TRUST_NOTICE);
    }

    const granted = await grantWorkspaceTrustApi("/home/alice", { sessionId: "sess-1" }, mockFetch);
    expect(granted.ok).toBe(true);
    if (granted.ok) {
      expect(granted.status.persistence).toBe("session-only");
    }

    const revoked = await revokeWorkspaceTrustApi("/home/alice", "User revoked", mockFetch);
    expect(revoked.ok).toBe(true);
    if (revoked.ok) expect(revoked.revoked).toBe(true);

    expect(calls.length).toBe(3);
  });

  it("passes projectMcpParseError through check and grant, and omits it when absent", async () => {
    const hint = ".rax/mcp.json: Unexpected token";
    const statusBody = (extra: object) => ({
      canonicalPath: "/w",
      isHomeDirectory: false,
      trusted: false,
      persistence: "untrusted",
      hasProjectMcp: true,
      projectMcpServers: [],
      ...extra,
    });
    const withHint = (async (_u: string | URL | Request, init?: RequestInit) =>
      new Response(
        JSON.stringify(
          (init?.method ?? "GET") === "POST"
            ? { grant: makeGrant(), status: statusBody({ projectMcpParseError: hint }) }
            : statusBody({ projectMcpParseError: hint }),
        ),
        { status: 200 },
      )) as typeof fetch;
    const without = (async (_u: string | URL | Request) =>
      new Response(JSON.stringify(statusBody({})), { status: 200 })) as typeof fetch;

    const c = await checkWorkspaceTrustApi("/w", undefined, withHint);
    expect(c.ok && c.status.projectMcpParseError).toBe(hint);
    const g = await grantWorkspaceTrustApi("/w", {}, withHint);
    expect(g.ok && g.status.projectMcpParseError).toBe(hint);
    const n = await checkWorkspaceTrustApi("/w", undefined, without);
    expect(n.ok && "projectMcpParseError" in n.status).toBe(false);
  });

  it("copyTextToClipboard writes the exact text and reports success or failure", async () => {
    const written: string[] = [];
    const ok = await copyTextToClipboard("exact text", { writeText: async (t: string) => void written.push(t) });
    expect(ok).toBe(true);
    expect(written).toEqual(["exact text"]);
    expect(
      await copyTextToClipboard("x", {
        writeText: async () => {
          throw new Error("denied");
        },
      }),
    ).toBe(false);
    expect(await copyTextToClipboard("x", undefined)).toBe(false);
  });
});
