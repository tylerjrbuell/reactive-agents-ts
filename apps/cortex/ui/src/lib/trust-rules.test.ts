// Run: bun run --cwd apps/cortex/ui test src/lib/trust-rules.test.ts
import { describe, expect, test } from "bun:test";
import {
  filterTrustGrants,
  formatGrantTtl,
  formatGrantUsage,
  grantStatusOf,
  groupGrantsByScope,
  resolveMcpTrustMode,
  type TrustGrantWire,
} from "./trust-rules.js";

const NOW = 1_700_000_000_000;

function makeGrant(over: Partial<TrustGrantWire> = {}): TrustGrantWire {
  return {
    id: "g-1",
    scope: "workspace",
    scopeOwnerId: "/repo/a",
    workspaceRoot: "/repo/a",
    target: "shell:bun test",
    effectCeiling: "write",
    createdAt: NOW - 10_000,
    expiresAt: NOW + 30 * 60_000,
    maxCalls: 10,
    callsUsed: 3,
    costUsed: 0.05,
    maxCost: 1.0,
    reason: "Allow test runner",
    ...over,
  };
}

describe("trust-rules pure helpers", () => {
  test("classifies active, expired, exhausted, and revoked grant states", () => {
    expect(grantStatusOf(makeGrant(), NOW)).toBe("active");
    expect(grantStatusOf(makeGrant({ expiresAt: NOW - 1 }), NOW)).toBe("expired");
    expect(grantStatusOf(makeGrant({ callsUsed: 10, maxCalls: 10 }), NOW)).toBe("exhausted");
    expect(grantStatusOf(makeGrant({ revokedAt: NOW - 5 }), NOW)).toBe("revoked");
  });

  test("filters and groups grants cleanly by scope", () => {
    const grants: TrustGrantWire[] = [
      makeGrant({ id: "g-sess", scope: "session", target: "mcp:docs:search", workspaceRoot: undefined }),
      makeGrant({ id: "g-ws", scope: "workspace", target: "shell:bun test" }),
      makeGrant({ id: "g-exp", scope: "global", target: "tool:foo", expiresAt: NOW - 100 }),
    ];

    const active = filterTrustGrants(grants, { now: NOW });
    expect(active.map((g) => g.id)).toEqual(["g-sess", "g-ws"]);

    const withInactive = filterTrustGrants(grants, { showInactive: true, now: NOW });
    expect(withInactive).toHaveLength(3);

    const searchWs = filterTrustGrants(grants, { search: "bun test", now: NOW });
    expect(searchWs.map((g) => g.id)).toEqual(["g-ws"]);

    const grouped = groupGrantsByScope(active);
    expect(grouped.map((g) => g.scope)).toEqual(["session", "workspace"]);
  });

  test("formats TTL and usage meters accurately", () => {
    expect(formatGrantTtl(undefined, NOW)).toBe("No expiry");
    expect(formatGrantTtl(NOW - 10, NOW)).toBe("Expired");
    expect(formatGrantTtl(NOW + 25 * 60_000, NOW)).toBe("25m left");
    expect(formatGrantTtl(NOW + 5 * 3_600_000, NOW)).toBe("5h left");
    expect(formatGrantUsage(makeGrant())).toBe("3/10 calls · $0.05/$1.00");
    expect(formatGrantUsage(makeGrant({ maxCalls: undefined, maxCost: undefined, callsUsed: 0, costUsed: 0 }))).toBe("Unused");
  });

  test("resolves MCP trustMode with legacy readOnly and trustAnnotations fallback", () => {
    expect(resolveMcpTrustMode({ trustMode: "trust-all" })).toBe("trust-all");
    expect(resolveMcpTrustMode({ readOnly: true })).toBe("read-only-server");
    expect(resolveMcpTrustMode({ trustAnnotations: true })).toBe("trust-hints");
    expect(resolveMcpTrustMode({})).toBe("ask");
  });
});
