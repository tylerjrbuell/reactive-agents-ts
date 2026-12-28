// Run: bun run repo test packages/core/tests/trust-grant.test.ts
import { describe, it, expect, afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Either, Option, Schema } from "effect";
import {
  TrustGrantId,
  TrustScopeSchema,
  TrustEffectCeilingSchema,
  MCPTrustModeSchema,
  PauseReasonKindSchema,
  TrustTargetSchema,
  TrustGrantSchema,
  TrustGrantInputSchema,
  TrustGrantApprovalPayloadSchema,
  PendingApprovalBatchSchema,
  validateTrustTarget,
  parseTrustTarget,
  canonicalizeWorkspaceRoot,
  normalizePathTrustTarget,
  computeMCPAnnotationsHash,
  TrustGrantError,
  TrustGrantStore,
  TrustGrantStoreLive,
  makeTrustGrantStore,
  makeTrustGrantStoreLayer,
  makeNarrowedTrustGrantStore,
  computeTrustReceipt,
} from "../src/index.js";
import type { TrustGrantReceiptSummary } from "../src/index.js";

describe("TrustGrant schemas & target validation", () => {
  it("decodes valid literal schemas and branded TrustGrantId", () => {
    const id = Schema.decodeUnknownSync(TrustGrantId)("tg_01");
    expect(String(id)).toBe("tg_01");

    for (const s of ["session", "bot", "workspace", "global"] as const) {
      expect(Schema.decodeUnknownSync(TrustScopeSchema)(s)).toBe(s);
    }
    for (const c of ["read", "write"] as const) {
      expect(Schema.decodeUnknownSync(TrustEffectCeilingSchema)(c)).toBe(c);
    }
    for (const m of ["ask", "trust-hints", "read-only-server", "trust-all"] as const) {
      expect(Schema.decodeUnknownSync(MCPTrustModeSchema)(m)).toBe(m);
    }
    for (const k of [
      "mcp-untrusted-readonly-hint",
      "mcp-unannotated",
      "mcp-annotations-changed",
      "shell-unknown-runner",
      "grant-expired",
      "write",
      "destructive",
    ] as const) {
      expect(Schema.decodeUnknownSync(PauseReasonKindSchema)(k)).toBe(k);
    }
  }, 15000);

  it("enforces strict TrustTargetSchema validation at parse time", () => {
    expect(Either.isRight(Schema.decodeUnknownEither(TrustTargetSchema)("shell:bun test"))).toBe(true);
    expect(Either.isRight(Schema.decodeUnknownEither(TrustTargetSchema)("mcp:github:*"))).toBe(true);
    expect(Either.isRight(Schema.decodeUnknownEither(TrustTargetSchema)("path:file-write:src/**"))).toBe(true);
    expect(Either.isRight(Schema.decodeUnknownEither(TrustTargetSchema)("tool:web-search"))).toBe(true);

    for (const bad of ["*", "**", "mcp:*", "shell:bash", "shell:node", "shell:git *", "path:file-write:**"]) {
      expect(Either.isLeft(Schema.decodeUnknownEither(TrustTargetSchema)(bad))).toBe(true);
    }
  }, 15000);

  it("decodes TrustGrant, TrustGrantInput, TrustGrantApprovalPayload, and PendingApprovalBatch", () => {
    const grant = Schema.decodeUnknownSync(TrustGrantSchema)({
      id: "tg_1",
      scope: "session",
      scopeOwnerId: "sess-1",
      target: "shell:bun test",
      effectCeiling: "read",
      createdAt: 1000,
      callsUsed: 0,
      costUsed: 0,
    });
    expect(grant.target).toBe("shell:bun test");

    const input = Schema.decodeUnknownSync(TrustGrantInputSchema)({
      scope: "workspace",
      scopeOwnerId: "agent-1",
      workspaceRoot: "/tmp/ws",
      target: "path:file-write:src/**",
      maxCalls: 10,
      maxCost: 1.5,
    });
    expect(input.maxCalls).toBe(10);

    const payload = Schema.decodeUnknownSync(TrustGrantApprovalPayloadSchema)({
      scope: "bot",
      target: "mcp:github:list_issues",
      mcpTrustMode: "trust-hints",
      ttlMs: 60_000,
    });
    expect(payload.mcpTrustMode).toBe("trust-hints");

    const batch = Schema.decodeUnknownSync(PendingApprovalBatchSchema)({
      batchId: "batch-1",
      iteration: 2,
      items: [
        {
          gateId: "gate-1",
          toolCallId: "tc-1",
          toolName: "shell-execute",
          args: { command: "bun test" },
          effect: "write",
          pauseReasonKind: "shell-unknown-runner",
        },
      ],
    });
    expect(batch.items.length).toBe(1);
  }, 15000);

  it("rejects unanchored wildcards and malformed targets", () => {
    const rejected = [
      "",
      "   ",
      "*",
      "**",
      "mcp:*",
      "mcp:*:*",
      "shell:*",
      "path:*:**",
      "path:*",
      "tool:*",
      "unknown:foo",
      "bare-string",
    ];
    for (const raw of rejected) {
      const res = validateTrustTarget(raw);
      expect(res.ok).toBe(false);
      expect(parseTrustTarget(raw)).toBeUndefined();
    }
  }, 15000);

  it("validates mcp:<server>:<tool> targets strictly", () => {
    const exact = validateTrustTarget("mcp:github:list_issues");
    expect(exact).toEqual({
      ok: true,
      parsed: {
        kind: "mcp",
        server: "github",
        tool: "list_issues",
        wildcard: false,
        canonical: "mcp:github:list_issues",
      },
    });

    const serverWild = validateTrustTarget("mcp:github:*");
    expect(serverWild).toEqual({
      ok: true,
      parsed: {
        kind: "mcp",
        server: "github",
        tool: "*",
        wildcard: true,
        canonical: "mcp:github:*",
      },
    });

    for (const bad of [
      "mcp:github:list_*",
      "mcp:git*:list",
      "mcp::list",
      "mcp:github:",
      "mcp:github",
      "mcp:a/b:tool",
      "mcp:git hub:tool",
      "mcp:github:list issues",
    ]) {
      expect(validateTrustTarget(bad).ok).toBe(false);
    }
  }, 15000);

  it("validates shell:<cmd-prefix> and rejects bare/launcher/interpreter prefixes, wildcards, and operators", () => {
    const valid = [
      ["shell:bun test", ["bun", "test"], "shell:bun test"],
      ["shell:bun   run   build", ["bun", "run", "build"], "shell:bun run build"],
      ["shell:node scripts/check.js", ["node", "scripts/check.js"], "shell:node scripts/check.js"],
      ["shell:git status", ["git", "status"], "shell:git status"],
      ["shell:gh pr view", ["gh", "pr", "view"], "shell:gh pr view"],
      ["shell:cargo test", ["cargo", "test"], "shell:cargo test"],
      ["shell:pytest", ["pytest"], "shell:pytest"],
    ] as const;

    for (const [raw, tokens, canonical] of valid) {
      const res = validateTrustTarget(raw);
      expect(res.ok).toBe(true);
      if (res.ok && res.parsed.kind === "shell") {
        expect(res.parsed.tokens).toEqual([...tokens]);
        expect(res.parsed.canonical).toBe(canonical);
      }
    }

    const rejected = [
      // wildcards anywhere
      "shell:*",
      "shell:git *",
      "shell:bun * test",
      "shell:cargo test*",
      // control operators
      "shell:git status; rm -rf /",
      "shell:git status && echo hi",
      "shell:git status || true",
      "shell:git status | cat",
      "shell:git status &",
      "shell:echo `id`",
      "shell:echo $(id)",
      "shell:git status\nid",
      "shell:git status > out.txt",
      "shell:cat < /etc/passwd",
      // shells / launchers / priv-esc even with subcommands or paths
      "shell:sh",
      "shell:sh script.sh",
      "shell:bash",
      "shell:/usr/bin/bash script.sh",
      "shell:zsh -f",
      "shell:dash script.sh",
      "shell:ksh script.sh",
      "shell:fish script.sh",
      "shell:env bun test",
      "shell:/usr/bin/env python3 app.py",
      "shell:xargs echo",
      "shell:sudo git status",
      "shell:su root",
      "shell:doas git status",
      "shell:eval ls",
      "shell:exec ls",
      "shell:command ls",
      "shell:nohup bun test",
      // bare interpreters
      "shell:node",
      "shell:/usr/local/bin/node",
      "shell:bun",
      "shell:deno",
      "shell:python",
      "shell:python3",
      "shell:ruby",
      "shell:perl",
      "shell:php",
      // interpreter + flag as token 1
      "shell:python3 -c print(1)",
      "shell:node -e console.log(1)",
      "shell:bun -e 1",
      "shell:node --eval 1",
      "shell:bun -x evil",
      "shell:python3 -m http.server",
      "shell:ruby -e puts",
      // inline eval flags anywhere
      "shell:git -e foo",
      "shell:pytest -c cfg",
      "shell:cargo --eval x",
      "shell:cargo --eval=x",
      "shell:foo -p bar",
      "shell:foo --print",
    ];

    for (const raw of rejected) {
      const res = validateTrustTarget(raw);
      expect(res.ok).toBe(false);
    }
  }, 15000);

  it("validates shell-exact:<command> targets and rejects empty, wildcard, bare launcher/interpreter, and inline-eval targets", () => {
    const loopCmd = "for f in a b; do bun run repo status; done";
    const loopRes = validateTrustTarget(`shell-exact:${loopCmd}`);
    expect(loopRes).toEqual({
      ok: true,
      parsed: {
        kind: "shell-exact",
        command: loopCmd,
        canonical: `shell-exact:${loopCmd}`,
      },
    });
    expect(parseTrustTarget(`shell-exact:${loopCmd}`)).toEqual({
      kind: "shell-exact",
      command: loopCmd,
      canonical: `shell-exact:${loopCmd}`,
    });
    expect(Either.isRight(Schema.decodeUnknownEither(TrustTargetSchema)(`shell-exact:${loopCmd}`))).toBe(true);

    // Trims outer whitespace while preserving internal command text verbatim
    const padded = validateTrustTarget("shell-exact:  echo  $(bun run repo status)  ");
    expect(padded).toEqual({
      ok: true,
      parsed: {
        kind: "shell-exact",
        command: "echo  $(bun run repo status)",
        canonical: "shell-exact:echo  $(bun run repo status)",
      },
    });

    for (const allowed of [
      "shell-exact:FOO=1 bun run repo status",
      "shell-exact:echo $(bun run repo status)",
      "shell-exact:(bun run repo status)",
      'shell-exact:for p in core tools; do bun run repo test "packages/$p"; done',
    ]) {
      const res = validateTrustTarget(allowed);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.parsed.kind).toBe("shell-exact");
      }
    }

    const rejected = [
      // empty / blank / punctuation-only
      "shell-exact:",
      "shell-exact:   ",
      "shell-exact:;;;",
      "shell-exact:()",
      // unanchored wildcards
      "shell-exact:*",
      "shell-exact: *",
      "shell-exact:**",
      // inline eval flags
      "shell-exact:bash -c echo",
      'shell-exact:node -e "1+1"',
      "shell-exact:bun --eval 1",
      "shell-exact:bun --eval=1",
      'shell-exact:node -p "1+1"',
      'shell-exact:node --print "1+1"',
      "shell-exact:node --print=1",
      'shell-exact:for f in a b; do bash -c "echo $f"; done',
      "shell-exact:(node -e)",
      // bare single-token launchers & interpreters
      "shell-exact:bash",
      "shell-exact:/usr/bin/bash",
      "shell-exact:sh",
      "shell-exact:sudo",
      "shell-exact:node",
      "shell-exact:python3",
      // control chars
      "shell-exact:echo hi\nid",
      "shell-exact:echo hi\0",
    ];
    for (const bad of rejected) {
      expect(validateTrustTarget(bad).ok).toBe(false);
      expect(parseTrustTarget(bad)).toBeUndefined();
      expect(Either.isLeft(Schema.decodeUnknownEither(TrustTargetSchema)(bad))).toBe(true);
    }
  }, 15000);

  it("validates path:<tool>:<glob> and rejects unanchored wildcards, traversal, .git, and secrets", () => {
    const res1 = validateTrustTarget("path:file-write:./src/components/**");
    expect(res1).toEqual({
      ok: true,
      parsed: {
        kind: "path",
        tool: "file-write",
        glob: "src/components/**",
        canonical: "path:file-write:src/components/**",
      },
    });

    const res2 = validateTrustTarget("path:file-read:packages\\core\\src\\*.ts");
    expect(res2.ok).toBe(true);
    if (res2.ok && res2.parsed.kind === "path") {
      expect(res2.parsed.glob).toBe("packages/core/src/*.ts");
    }

    for (const bad of [
      "path:file-write:*",
      "path:file-write:**",
      "path:file-write:/**",
      "path:file-write:**/*",
      "path:file-write:./*",
      "path:file-write:./**",
      "path:file-write:../outside/**",
      "path:file-write:src/../../etc/passwd",
      "path:file-write:/etc/passwd",
      "path:file-write:.git",
      "path:file-write:.git/**",
      "path:file-write:sub/.git/config",
      "path:file-write:.env",
      "path:file-write:.env.local",
      "path:file-write:apps/web/.env.production",
      "path:file-write:certs/server.pem",
      "path:file-write:secrets/*.key",
      "path:file-write:.ssh/**",
      "path:file-write:.aws/**",
      "path:file-write:.gnupg/**",
      "path:file-write:.npmrc",
      "path:file-write:.netrc",
      "path:file-write:keys/id_rsa",
      "path:file-write:keys/id_ed25519",
      "path:*:src/**",
      "path::src/**",
      "path:file-write:",
    ]) {
      expect(validateTrustTarget(bad).ok).toBe(false);
    }
  }, 15000);

  it("validates tool:<name> targets", () => {
    expect(validateTrustTarget("tool:web-search")).toEqual({
      ok: true,
      parsed: {
        kind: "tool",
        name: "web-search",
        canonical: "tool:web-search",
      },
    });
    for (const bad of ["tool:*", "tool:web-*", "tool:", "tool:a b"]) {
      expect(validateTrustTarget(bad).ok).toBe(false);
    }
  }, 15000);
});

describe("symlink-safe normalizePathTrustTarget & canonicalizeWorkspaceRoot", () => {
  const tempBase = mkdtempSync(join(tmpdir(), "ra-trust-grant-"));
  const wsDir = join(tempBase, "workspace");
  const outsideDir = join(tempBase, "outside");
  const wsAlias = join(tempBase, "workspace-alias");

  mkdirSync(join(wsDir, "src", "nested"), { recursive: true });
  mkdirSync(join(wsDir, ".git"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "secret.txt"), "top-secret");
  writeFileSync(join(wsDir, ".env"), "API_KEY=secret");
  symlinkSync(outsideDir, join(wsDir, "escape-link"));
  symlinkSync(join(wsDir, ".git"), join(wsDir, "git-link"));
  symlinkSync(join(wsDir, ".env"), join(wsDir, "env-link"));
  symlinkSync(wsDir, join(wsDir, "root-link"));
  symlinkSync(join(wsDir, "src"), join(wsDir, "src-link"));
  symlinkSync(wsDir, wsAlias);

  afterAll(() => {
    rmSync(tempBase, { recursive: true, force: true });
  });

  it("canonicalizes symlinked workspaceRoot consistently", () => {
    const realWs = realpathSync(wsDir);
    expect(canonicalizeWorkspaceRoot(wsDir)).toBe(realWs);
    expect(canonicalizeWorkspaceRoot(wsAlias)).toBe(realWs);
  }, 15000);

  it("normalizes safe relative, ./-prefixed, non-existent, and in-workspace absolute paths", () => {
    const realWs = realpathSync(wsDir);

    const r1 = normalizePathTrustTarget("./src/nested/**", wsAlias);
    expect(r1).toEqual({
      ok: true,
      workspaceRoot: realWs,
      normalizedGlob: "src/nested/**",
    });

    const r2 = normalizePathTrustTarget(join(wsDir, "src", "**"), wsDir);
    expect(r2).toEqual({
      ok: true,
      workspaceRoot: realWs,
      normalizedGlob: "src/**",
    });

    const r3 = normalizePathTrustTarget("src/future-dir/deep/**", wsDir);
    expect(r3).toEqual({
      ok: true,
      workspaceRoot: realWs,
      normalizedGlob: "src/future-dir/deep/**",
    });

    // Symlink staying inside workspace canonicalizes to target subdir
    const r4 = normalizePathTrustTarget("src-link/**", wsDir);
    expect(r4).toEqual({
      ok: true,
      workspaceRoot: realWs,
      normalizedGlob: "src/**",
    });
  }, 15000);

  it("rejects symlink escapes, traversal, symlinked .git/.env, and symlinked workspace root wildcards", () => {
    for (const attempt of [
      "escape-link/**",
      "escape-link/secret.txt",
      "escape-link/nonexistent/deep/**",
      "../outside/**",
      "src/../../outside/**",
      join(outsideDir, "secret.txt"),
      "git-link/**",
      "env-link",
      "root-link/**",
      "**",
      "*",
      "./**",
      ".",
    ]) {
      const res = normalizePathTrustTarget(attempt, wsDir);
      expect(res.ok).toBe(false);
    }
  }, 15000);
});

describe("computeMCPAnnotationsHash", () => {
  it("produces deterministic sha256 matching node:crypto and distinguishes fields", () => {
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: null,
          idempotentHint: true,
          effect: "read",
        }),
        "utf8",
      )
      .digest("hex");

    const h1 = computeMCPAnnotationsHash(
      { idempotentHint: true, readOnlyHint: true, destructiveHint: false },
      "read",
    );
    const h2 = computeMCPAnnotationsHash(
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      "read",
    );
    expect(h1).toBe(expected);
    expect(h1).toBe(h2);
    expect(h1.length).toBe(64);

    // Changing any field or effect changes the hash
    expect(computeMCPAnnotationsHash({ readOnlyHint: true }, "write")).not.toBe(
      computeMCPAnnotationsHash({ readOnlyHint: true }, "read"),
    );
    expect(computeMCPAnnotationsHash({ readOnlyHint: false })).not.toBe(
      computeMCPAnnotationsHash({}),
    );
  }, 15000);
});

describe("TrustGrantStore service", () => {
  const tempWs = mkdtempSync(join(tmpdir(), "ra-grant-store-"));
  const outside = mkdtempSync(join(tmpdir(), "ra-grant-outside-"));
  mkdirSync(join(tempWs, "src"), { recursive: true });
  symlinkSync(outside, join(tempWs, "escape"));

  afterAll(() => {
    rmSync(tempWs, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("upserts, deduplicates on (scope, scopeOwnerId, workspaceRoot, target), and updates in place", async () => {
    const result = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      const g1 = yield* store.upsert(
        {
          scope: "workspace",
          scopeOwnerId: "agent-a",
          workspaceRoot: tempWs,
          target: "shell:bun   test",
          maxCalls: 5,
        },
        1000,
      );
      const g2 = yield* store.upsert(
        {
          scope: "workspace",
          scopeOwnerId: "agent-a",
          workspaceRoot: tempWs,
          target: "shell:bun test",
          maxCalls: 12,
          reason: "extended",
        },
        2000,
      );
      const all = yield* store.list({ now: 2000 });
      return { g1, g2, all };
    }).pipe(Effect.provide(TrustGrantStoreLive), Effect.runPromise);

    expect(result.g1.id).toBe(result.g2.id);
    expect(result.g2.target).toBe("shell:bun test");
    expect(result.g2.maxCalls).toBe(12);
    expect(result.g2.reason).toBe("extended");
    expect(result.g2.createdAt).toBe(1000);
    expect(result.g2.updatedAt).toBe(2000);
    expect(result.all.length).toBe(1);
  }, 15000);

  it("rejects invalid target, missing workspaceRoot for workspace scope, symlink escape, and invalid budgets", async () => {
    const err1 = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      return yield* store.upsert({
        scope: "session",
        scopeOwnerId: "s1",
        target: "shell:bash",
      });
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.flip, Effect.runPromise);
    expect(err1._tag).toBe("TrustGrantError");
    expect(err1.code).toBe("invalid-target");

    const err2 = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      return yield* store.upsert({
        scope: "workspace",
        scopeOwnerId: "a1",
        target: "shell:git status",
      });
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.flip, Effect.runPromise);
    expect(err2._tag).toBe("TrustGrantError");
    expect(err2.code).toBe("invalid-workspace");

    const err3 = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      return yield* store.upsert({
        scope: "workspace",
        scopeOwnerId: "a1",
        workspaceRoot: tempWs,
        target: "path:file-write:escape/**",
      });
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.flip, Effect.runPromise);
    expect(err3._tag).toBe("TrustGrantError");
    expect(err3.code).toBe("invalid-target");

    const err4 = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      return yield* store.upsert({
        scope: "session",
        scopeOwnerId: "s1",
        target: "shell:git status",
        maxCalls: -1,
      });
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.flip, Effect.runPromise);
    expect(err4._tag).toBe("TrustGrantError");
    expect(err4.code).toBe("invalid-budget");
  }, 15000);

  it("allows shell-exact targets at session scope and rejects workspace, global, and bot scopes", async () => {
    const exactTarget = "shell-exact:for f in a b; do bun run repo status; done";

    const sessionGrant = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      return yield* store.upsert(
        {
          scope: "session",
          scopeOwnerId: "sess-1",
          target: `  ${exactTarget}  `,
          maxCalls: 3,
        },
        1000,
      );
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.runPromise);

    expect(sessionGrant.scope).toBe("session");
    expect(sessionGrant.target).toBe(exactTarget);

    const workspaceErr = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      return yield* store.upsert({
        scope: "workspace",
        scopeOwnerId: "agent-1",
        workspaceRoot: tempWs,
        target: exactTarget,
      });
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.flip, Effect.runPromise);
    expect(workspaceErr._tag).toBe("TrustGrantError");
    expect(workspaceErr.code).toBe("invalid-target");

    const globalErr = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      return yield* store.upsert({
        scope: "global",
        scopeOwnerId: "user-1",
        target: exactTarget,
      });
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.flip, Effect.runPromise);
    expect(globalErr._tag).toBe("TrustGrantError");
    expect(globalErr.code).toBe("invalid-target");

    const botErr = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      return yield* store.upsert({
        scope: "bot",
        scopeOwnerId: "bot-1",
        target: exactTarget,
      });
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.flip, Effect.runPromise);
    expect(botErr._tag).toBe("TrustGrantError");
    expect(botErr.code).toBe("invalid-target");
  }, 15000);

  it("enforces TTL, maxCalls, maxCost, and revocation atomically and supports revival on re-upsert", async () => {
    const res = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;

      // TTL grant
      const ttlGrant = yield* store.upsert(
        {
          scope: "session",
          scopeOwnerId: "s1",
          target: "shell:git status",
          ttlMs: 500,
        },
        1000,
      );
      const ttlOk = yield* store.recordUsage(ttlGrant.id, 0, 1499);
      const ttlExpired = yield* store.recordUsage(ttlGrant.id, 0, 1500);

      // maxCalls grant
      const callGrant = yield* store.upsert(
        {
          scope: "session",
          scopeOwnerId: "s1",
          target: "tool:web-search",
          maxCalls: 2,
        },
        1000,
      );
      const c1 = yield* store.recordUsage(callGrant.id, 0, 1001);
      const c2 = yield* store.recordUsage(callGrant.id, 0, 1002);
      const c3 = yield* store.recordUsage(callGrant.id, 0, 1003);

      // maxCost grant (with float normalization 0.1 + 0.2 = 0.3)
      const costGrant = yield* store.upsert(
        {
          scope: "session",
          scopeOwnerId: "s1",
          target: "mcp:github:list_issues",
          maxCost: 0.3,
        },
        1000,
      );
      const m1 = yield* store.recordUsage(costGrant.id, 0.1, 1001);
      const m2 = yield* store.recordUsage(costGrant.id, 0.2, 1002);
      const m3 = yield* store.recordUsage(costGrant.id, 0.01, 1003);

      // Revoke and revive
      const revoked1 = yield* store.revoke(callGrant.id, "user revoked", 1100);
      const revoked2 = yield* store.revoke(callGrant.id, "again", 1101);
      const afterRevoke = yield* store.recordUsage(callGrant.id, 0, 1102);

      const revived = yield* store.upsert(
        {
          scope: "session",
          scopeOwnerId: "s1",
          target: "tool:web-search",
          maxCalls: 3,
        },
        1200,
      );
      const afterRevive = yield* store.recordUsage(revived.id, 0, 1201);

      // Unknown id
      const missing = yield* store.recordUsage(Schema.decodeUnknownSync(TrustGrantId)("tg_missing"), 0, 1201);

      return {
        ttlOk,
        ttlExpired,
        c1,
        c2,
        c3,
        m1,
        m2,
        m3,
        revoked1,
        revoked2,
        afterRevoke,
        revived,
        afterRevive,
        missing,
      };
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.runPromise);

    expect(res.ttlOk.ok).toBe(true);
    expect(res.ttlExpired).toMatchObject({ ok: false, reason: "ttl" });

    expect(res.c1.ok).toBe(true);
    expect(res.c2.ok).toBe(true);
    expect(res.c3).toMatchObject({ ok: false, reason: "max-calls" });

    expect(res.m1.ok).toBe(true);
    expect(res.m2.ok).toBe(true);
    if (res.m2.ok) {
      expect(res.m2.grant.costUsed).toBe(0.3);
    }
    expect(res.m3).toMatchObject({ ok: false, reason: "max-cost" });

    expect(res.revoked1).toBe(true);
    expect(res.revoked2).toBe(false);
    expect(res.afterRevoke).toMatchObject({ ok: false, reason: "revoked" });

    expect(res.revived.revokedAt).toBeUndefined();
    expect(res.revived.callsUsed).toBe(0);
    expect(res.revived.costUsed).toBe(0);
    expect(res.afterRevive.ok).toBe(true);
    if (res.afterRevive.ok) {
      expect(res.afterRevive.grant.callsUsed).toBe(1);
    }

    expect(res.missing).toEqual({ ok: false, reason: "not-found" });
  }, 15000);

  it("filters list by scope, scopeOwnerId, workspaceRoot, includeExpired, and includeRevoked", async () => {
    const out = await Effect.gen(function* () {
      const store = yield* TrustGrantStore;
      const g1 = yield* store.upsert(
        { scope: "session", scopeOwnerId: "s1", target: "shell:git status", expiresAt: 1500 },
        1000,
      );
      const g2 = yield* store.upsert(
        { scope: "workspace", scopeOwnerId: "a1", workspaceRoot: tempWs, target: "path:file-write:./src/**" },
        1000,
      );
      yield* store.revoke(g2.id, "done", 1200);

      const activeAt2000 = yield* store.list({ now: 2000 });
      const withExpired = yield* store.list({ now: 2000, includeExpired: true });
      const withRevoked = yield* store.list({ now: 1100, includeRevoked: true, workspaceRoot: tempWs });
      return { g1, g2, activeAt2000, withExpired, withRevoked };
    }).pipe(Effect.provide(makeTrustGrantStoreLayer()), Effect.runPromise);

    expect(out.activeAt2000.length).toBe(0);
    expect(out.withExpired.map((g) => g.id)).toEqual([out.g1.id]);
    expect(out.withRevoked.map((g) => g.id)).toEqual([out.g2.id]);
    expect(out.g2.target).toBe("path:file-write:src/**");
  }, 15000);

  it("enforces monotonic child <= parent isolation in makeNarrowedTrustGrantStore", async () => {
    const outcome = await Effect.gen(function* () {
      const parent = yield* makeTrustGrantStore();
      const readGrant = yield* parent.upsert(
        { scope: "session", scopeOwnerId: "s1", target: "shell:git status", effectCeiling: "read" },
        1000,
      );
      const writeGrant = yield* parent.upsert(
        { scope: "session", scopeOwnerId: "s1", target: "path:file-write:src/**", effectCeiling: "write" },
        1000,
      );

      const child = makeNarrowedTrustGrantStore(parent, (g) => g.effectCeiling === "read");

      const childList = yield* child.list({ now: 1000 });
      const gotRead = yield* child.get(readGrant.id);
      const gotWrite = yield* child.get(writeGrant.id);

      const usageRead = yield* child.recordUsage(readGrant.id, 0, 1001);
      const usageWrite = yield* child.recordUsage(writeGrant.id, 0, 1001);

      const upsertErr = yield* Effect.flip(
        child.upsert({ scope: "session", scopeOwnerId: "s1", target: "tool:web-search" }, 1002),
      );
      const revokeErr = yield* Effect.flip(child.revoke(readGrant.id, "nope", 1002));
      const parentWriteAfter = yield* parent.get(writeGrant.id);
      const parentReadAfter = yield* parent.get(readGrant.id);

      return {
        childList,
        gotRead,
        gotWrite,
        usageRead,
        usageWrite,
        upsertErr,
        revokeErr,
        parentWriteAfter,
        parentReadAfter,
      };
    }).pipe(Effect.runPromise);

    expect(outcome.childList.length).toBe(1);
    expect(Option.isSome(outcome.gotRead)).toBe(true);
    expect(Option.isNone(outcome.gotWrite)).toBe(true);

    expect(outcome.usageRead.ok).toBe(true);
    expect(outcome.usageWrite).toEqual({ ok: false, reason: "not-found" });

    expect(outcome.upsertErr).toBeInstanceOf(TrustGrantError);
    expect(outcome.upsertErr.code).toBe("narrowed-readonly");
    expect(outcome.revokeErr).toBeInstanceOf(TrustGrantError);
    expect(outcome.revokeErr.code).toBe("narrowed-readonly");

    expect(Option.getOrThrow(outcome.parentReadAfter).callsUsed).toBe(1);
    expect(Option.getOrThrow(outcome.parentWriteAfter).callsUsed).toBe(0);
  }, 15000);
});

describe("TrustReceipt.trustGrants additive field", () => {
  const base = {
    terminatedBy: "final_answer_tool",
    goalAchieved: true,
    abstained: false,
    success: true,
    modelId: "test-model",
    now: 5000,
    toolCalls: [{ name: "file-read", ok: true }],
  };

  it("omits trustGrants when absent so existing receipts remain byte-identical", () => {
    const r1 = computeTrustReceipt(base);
    const r2 = computeTrustReceipt({ ...base, trustGrants: undefined });
    expect("trustGrants" in r1).toBe(false);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
  }, 15000);

  it("includes trustGrants verbatim when provided", () => {
    const summary: TrustGrantReceiptSummary = {
      created: 1,
      matched: 3,
      expired: 0,
      revoked: 0,
      grantsUsed: [
        { grantId: "tg_1", scope: "session", target: "shell:bun test", matchCount: 3 },
      ],
    };
    const r = computeTrustReceipt({ ...base, trustGrants: summary });
    expect(r.trustGrants).toEqual(summary);
  }, 15000);
});

describe("core root browser safety", () => {
  it("trust-grant modules avoid static node: imports so Cortex UI bundles stay clean", () => {
    for (const rel of [
      "../src/types/trust-target.ts",
      "../src/types/trust-grant.ts",
      "../src/services/trust-grant-store.ts",
    ]) {
      const text = readFileSync(join(import.meta.dir, rel), "utf8");
      expect(text).not.toMatch(/from\s+["']node:/);
    }
  }, 15000);
});
