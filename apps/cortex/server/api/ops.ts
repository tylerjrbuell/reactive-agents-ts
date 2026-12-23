/**
 * Typed ops over HTTP: `GET /api/ops` (catalog) and `POST /api/ops/:id` (run one op).
 *
 * The router authenticates every request itself (`request-guard.ts` exempts `/api/ops*` from the
 * global `CORTEX_TOKEN` equality check so run tokens can pass). No token is a 401, even on loopback
 * and even when `CORTEX_TOKEN` is unset. A token's scopes (`services/run-tokens.ts`) must cover the
 * op's `effect`; a run token calling a destructive op gets 403 `approval_required` (it stays behind
 * the approval gate). Input is decoded with the op's own Effect Schema; the handler is
 * `op.run(deps, input)` over the same `CortexOpDeps` the external MCP facade uses.
 */
import { Effect, Either, ParseResult, Schema } from "effect";
import { Elysia } from "elysia";
import { getCortexOp, listCortexOps, projectOpToJsonSchema } from "../ops/registry.js";
import type { CortexOpDeps, CortexOpError } from "../ops/types.js";
import { presentedToken } from "../request-guard.js";
import { scopeForEffect, type RunTokenService, type TokenGrant } from "../services/run-tokens.js";

const json = (status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const unauthorized = (): Response =>
  json(401, { error: "Unauthorized: send a run token, the user token file value or CORTEX_TOKEN as a Bearer token." }, {
    "www-authenticate": 'Bearer realm="cortex-ops"',
  });

/** HTTP status for a handler failure: bad input 400, missing resource 404, anything else 422. */
const statusOf = (err: CortexOpError): number =>
  err.protocolInvalidParams === true || err.code === "invalid-params" ? 400 : err.code === "not-found" ? 404 : 422;

/** One-line, actionable reason a body failed the op's input Schema. */
function decodeReason(err: ParseResult.ParseError): string {
  const issue = ParseResult.ArrayFormatter.formatErrorSync(err)[0];
  if (issue === undefined) return "invalid input";
  const path = issue.path.map(String).join(".");
  return path === "" ? issue.message : `${path}: ${issue.message}`;
}

/** Options for {@link opsRouter}. */
export interface OpsRouterOptions {
  readonly tokens: RunTokenService;
  readonly deps: CortexOpDeps;
}

/** Create the Elysia router for `/api/ops`. */
export function opsRouter({ tokens, deps }: OpsRouterOptions) {
  const authenticate = (request: Request): TokenGrant | undefined => {
    const offered = presentedToken(request);
    return offered === undefined ? undefined : tokens.authenticate(offered);
  };

  const handleList = (request: Request): Response => {
    const grant = authenticate(request);
    if (grant === undefined) return unauthorized();
    const ops = listCortexOps()
      .filter((op) => grant.scopes.includes(scopeForEffect(op.effect)))
      .map((op) => ({ id: op.id, summary: op.summary, effect: op.effect, jsonSchema: projectOpToJsonSchema(op) }));
    return json(200, { ops });
  };

  const handleRun = async (request: Request, id: string): Promise<Response> => {
    const grant = authenticate(request);
    if (grant === undefined) return unauthorized();
    const op = getCortexOp(id);
    if (op === undefined) return json(404, { error: `Unknown op "${id}".` });
    const required = scopeForEffect(op.effect);
    if (!grant.scopes.includes(required)) {
      if (required === "destructive" && grant.kind === "run") {
        tokens.record({ kind: "approval_required", tokenId: grant.id, opId: op.id });
        return json(403, { error: "approval_required", message: `"${op.id}" is destructive; a run token cannot call it without approval.` });
      }
      tokens.record({ kind: "scope_denied", tokenId: grant.id, opId: op.id, required, scopes: grant.scopes });
      return json(403, { error: "scope_denied", requiredScope: required, message: `"${op.id}" needs the "${required}" scope.` });
    }
    const text = await request.text();
    let body: unknown = {};
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, { error: "invalid_input", message: "Body must be valid JSON." });
      }
    }
    const decoded = Schema.decodeUnknownEither(op.input)(body);
    if (Either.isLeft(decoded)) return json(400, { error: "invalid_input", message: decodeReason(decoded.left) });
    const outcome = await Effect.runPromise(Effect.either(op.run(deps, decoded.right)));
    if (Either.isRight(outcome)) return json(200, outcome.right ?? null);
    const err = outcome.left;
    return json(statusOf(err), { error: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) });
  };

  // Any other call under /api/ops/: the guard skipped the token check, so answer here, never via the SPA fallback.
  const wrongMethod = ({ request }: { readonly request: Request }): Response =>
    authenticate(request) === undefined ? unauthorized() : json(405, { error: "Use POST /api/ops/:id." }, { allow: "POST" });

  // Elysia ranks a method route above `.all`, so GET needs its own wildcard to beat the SPA's `GET /*`.
  return new Elysia()
    .get("/api/ops", ({ request }) => handleList(request))
    .post("/api/ops/:id", ({ request, params }) => handleRun(request, params.id), { parse: "none" })
    .get("/api/ops/*", wrongMethod)
    .all("/api/ops/*", wrongMethod);
}
