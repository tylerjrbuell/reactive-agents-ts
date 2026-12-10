import { describe, test, expect } from "bun:test";
import { Effect } from "effect";
import crypto from "crypto";
import { WebhookService, WebhookServiceLive } from "../../src/services/webhook-service.js";
import { createGitHubAdapter } from "../../src/adapters/github-adapter.js";
import type { WebhookRequest } from "../../src/adapters/webhook-adapter.js";

// ─── Helpers ────────────────────────────────────────────────────────────────

const makeGitHubRequest = (
  payload: Record<string, unknown>,
  event: string,
  secret?: string,
): WebhookRequest => {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "x-github-event": event,
    "content-type": "application/json",
  };
  if (secret) {
    const hmac = crypto.createHmac("sha256", secret);
    hmac.update(body);
    headers["x-hub-signature-256"] = `sha256=${hmac.digest("hex")}`;
  }
  return { body, headers };
};

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("WebhookService", () => {
  test("routes request to registered adapter", async () => {
    const req = makeGitHubRequest(
      { action: "opened", pull_request: { number: 1 } },
      "pull_request",
    );

    const event = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* WebhookService;
        // This test exercises routing, not auth — opt out of the fail-closed
        // signature requirement (F11).
        yield* svc.registerAdapter("/github", createGitHubAdapter(), undefined, {
          requireSignature: false,
        });
        return yield* svc.handleRequest("/github", req);
      }).pipe(Effect.provide(WebhookServiceLive())),
    );

    expect(event.source).toBe("webhook");
    expect(event.metadata["adapter"]).toBe("github");
    expect(event.metadata["githubEvent"]).toBe("pull_request");
    expect(event.metadata["category"]).toBe("pull_request.opened");
  });

  test("returns error for unknown path", async () => {
    const req: WebhookRequest = {
      body: "{}",
      headers: {},
    };

    const result = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const svc = yield* WebhookService;
        return yield* svc.handleRequest("/nonexistent", req);
      }).pipe(Effect.provide(WebhookServiceLive())),
    );

    expect(result._tag).toBe("Failure");
    // Extract the error message from the Exit
    const json = JSON.stringify(result);
    expect(json).toContain("No adapter registered for path");
    expect(json).toContain("404");
  });

  test("rejects invalid signature when secret configured", async () => {
    const body = JSON.stringify({ action: "push" });
    const req: WebhookRequest = {
      body,
      headers: {
        "x-github-event": "push",
        "x-hub-signature-256": "sha256=invalid",
      },
    };

    const result = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const svc = yield* WebhookService;
        yield* svc.registerAdapter(
          "/github",
          createGitHubAdapter(),
          "my-secret",
        );
        return yield* svc.handleRequest("/github", req);
      }).pipe(Effect.provide(WebhookServiceLive())),
    );

    expect(result._tag).toBe("Failure");
    const json = JSON.stringify(result);
    expect(json).toContain("Invalid webhook signature");
    expect(json).toContain("401");
  });

  // ── F11: fail-closed on secretless routes ───────────────────────────
  test("rejects a secretless route by default (fail-closed)", async () => {
    const req = makeGitHubRequest(
      { action: "opened", pull_request: { number: 1 } },
      "pull_request",
    );

    const result = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const svc = yield* WebhookService;
        // No secret, no explicit opt-out → must be refused unauthenticated.
        yield* svc.registerAdapter("/github", createGitHubAdapter());
        return yield* svc.handleRequest("/github", req);
      }).pipe(Effect.provide(WebhookServiceLive())),
    );

    expect(result._tag).toBe("Failure");
    expect(JSON.stringify(result)).toContain("401");
  });

  test("allows a secretless route only with explicit requireSignature:false", async () => {
    const req = makeGitHubRequest(
      { action: "opened", pull_request: { number: 1 } },
      "pull_request",
    );

    const event = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* WebhookService;
        yield* svc.registerAdapter("/github", createGitHubAdapter(), undefined, {
          requireSignature: false,
        });
        return yield* svc.handleRequest("/github", req);
      }).pipe(Effect.provide(WebhookServiceLive())),
    );

    expect(event.source).toBe("webhook");
  });

  test("filters events via route events allowlist without erroring", async () => {
    const secret = "hook-secret";
    const layer = WebhookServiceLive([
      { path: "/github", adapter: "github", secret, events: ["issues.opened", "push"] },
    ]);
    const opened = makeGitHubRequest({ action: "opened", issue: { number: 1 } }, "issues", secret);
    const closed = makeGitHubRequest({ action: "closed", issue: { number: 1 } }, "issues", secret);
    const pushReq = makeGitHubRequest({ ref: "refs/heads/main" }, "push", secret);

    const outcomes = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* WebhookService;
        const r1 = yield* svc.handleRequestOutcome("/github", opened);
        const r2 = yield* svc.handleRequestOutcome("/github", closed);
        const r3 = yield* svc.handleRequestOutcome("/github", pushReq);
        return [r1, r2, r3] as const;
      }).pipe(Effect.provide(layer)),
    );

    expect(outcomes[0]._tag).toBe("accepted");
    expect(outcomes[1]).toEqual({ _tag: "filtered", eventName: "issues.closed" });
    expect(outcomes[2]._tag).toBe("accepted");
  });
});
