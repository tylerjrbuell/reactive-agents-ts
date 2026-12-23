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
import {
  createCortexOpOfferStore,
  type CortexOpOfferStatus,
  type CortexOpOfferStore,
} from "../ops/offer-store.js";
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
  readonly offers?: CortexOpOfferStore;
  /** True when `CORTEX_TOKEN` is configured; disables unauthenticated loopback UI cookie-less shortcut. */
  readonly hasAccessToken?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract offer flag, optional sessionId, and op input payload from request URL + parsed body. */
function extractOfferEnvelope(
  request: Request,
  body: unknown,
): { readonly isOffer: boolean; readonly opInput: unknown; readonly sessionId?: string } {
  const url = new URL(request.url);
  const queryOffer = url.searchParams.get("offer") === "true" || url.searchParams.get("offer") === "1";
  const querySession = url.searchParams.get("sessionId")?.trim() || undefined;

  if (!isPlainRecord(body)) {
    return { isOffer: queryOffer, opInput: body, ...(querySession ? { sessionId: querySession } : {}) };
  }

  const bodyOffer = body.offer === true;
  const isOffer = queryOffer || bodyOffer;
  const sessionId =
    (typeof body.sessionId === "string" && body.sessionId.trim()) ||
    querySession ||
    undefined;

  if (!isOffer) {
    return { isOffer: false, opInput: body };
  }

  if (bodyOffer && isPlainRecord(body.input)) {
    return { isOffer: true, opInput: body.input, ...(sessionId ? { sessionId } : {}) };
  }

  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === "offer" || k === "_sessionId") continue;
    cleaned[k] = v;
  }
  return { isOffer: true, opInput: cleaned, ...(sessionId ? { sessionId } : {}) };
}

/** True when a loopback browser UI request (already vetted by `request-guard.ts`) calls without a token. */
function isTrustedLoopbackBrowser(request: Request): boolean {
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite === "same-origin" || secFetchSite === "same-site") return true;
  return request.headers.get("origin") !== null;
}

/** Create the Elysia router for `/api/ops`. */
export function opsRouter({ tokens, deps, offers, hasAccessToken = false }: OpsRouterOptions) {
  const offerStore = offers ?? deps.offerStore ?? createCortexOpOfferStore();

  const authenticate = (request: Request): TokenGrant | undefined => {
    const offered = presentedToken(request);
    return offered === undefined ? undefined : tokens.authenticate(offered);
  };

  /** Require an operator credential (rejects run tokens with 403; allows local loopback browser UI when no `CORTEX_TOKEN`). */
  const requireOperator = (request: Request): Response | null => {
    const offered = presentedToken(request);
    if (offered !== undefined) {
      const grant = tokens.authenticate(offered);
      if (grant === undefined) return unauthorized();
      if (grant.kind !== "operator") {
        return json(403, {
          error: "operator_required",
          message: "Run tokens cannot accept or dismiss Offer Cards; operator confirmation is required.",
        });
      }
      return null;
    }
    if (!hasAccessToken && isTrustedLoopbackBrowser(request)) return null;
    return unauthorized();
  };

  const handleList = (request: Request): Response => {
    const grant = authenticate(request);
    if (grant === undefined) return unauthorized();
    const url = new URL(request.url);
    const includeOfferable =
      (url.searchParams.get("offer") === "true" || url.searchParams.get("offer") === "1") &&
      grant.scopes.includes("read");
    const ops = listCortexOps()
      .filter((op) => grant.scopes.includes(scopeForEffect(op.effect)) || (includeOfferable && op.offerable === true))
      .map((op) => ({
        id: op.id,
        summary: op.summary,
        effect: op.effect,
        offerable: op.offerable === true,
        jsonSchema: projectOpToJsonSchema(op),
      }));
    return json(200, { ops });
  };

  const handleListOffers = (request: Request): Response => {
    const denied = requireOperator(request);
    if (denied !== null) return denied;
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
    const rawStatus = url.searchParams.get("status")?.trim();
    const status: CortexOpOfferStatus | undefined =
      rawStatus === "pending" || rawStatus === "accepted" || rawStatus === "dismissed" ? rawStatus : undefined;
    return json(200, { offers: offerStore.list({ ...(sessionId ? { sessionId } : {}), ...(status ? { status } : {}) }) });
  };

  const handleAcceptOffer = async (request: Request, offerId: string): Promise<Response> => {
    const denied = requireOperator(request);
    if (denied !== null) return denied;

    const text = await request.text();
    let inputOverride: Record<string, unknown> | undefined;
    if (text.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return json(400, { error: "invalid_input", message: "Body must be valid JSON." });
      }
      if (isPlainRecord(parsed) && parsed.input !== undefined) {
        if (!isPlainRecord(parsed.input)) {
          return json(400, { error: "invalid_input", message: 'Field "input" must be a JSON object.' });
        }
        inputOverride = parsed.input;
      }
    }

    const res = await offerStore.accept(offerId, deps, inputOverride);
    if (res.ok) return json(200, { ok: true, offer: res.offer, result: res.result });
    return json(res.status, {
      error: res.code,
      message: res.message,
      ...(res.offer ? { offer: res.offer } : {}),
    });
  };

  const handleDismissOffer = (request: Request, offerId: string): Response => {
    const denied = requireOperator(request);
    if (denied !== null) return denied;
    const res = offerStore.dismiss(offerId);
    if (res.ok) return json(200, { ok: true, offer: res.offer });
    return json(res.status, {
      error: res.code,
      message: res.message,
      ...(res.offer ? { offer: res.offer } : {}),
    });
  };

  const handleRun = async (request: Request, id: string): Promise<Response> => {
    const grant = authenticate(request);
    if (grant === undefined) return unauthorized();
    const op = getCortexOp(id);
    if (op === undefined) return json(404, { error: `Unknown op "${id}".` });

    const text = await request.text();
    let body: unknown = {};
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, { error: "invalid_input", message: "Body must be valid JSON." });
      }
    }

    const { isOffer, opInput, sessionId } = extractOfferEnvelope(request, body);

    if (isOffer) {
      if (!grant.scopes.includes("read")) {
        tokens.record({ kind: "scope_denied", tokenId: grant.id, opId: op.id, required: "read", scopes: grant.scopes });
        return json(403, { error: "scope_denied", requiredScope: "read", message: `"${op.id}" offer needs the "read" scope.` });
      }
      if (op.offerable !== true) {
        return json(400, {
          error: "not_offerable",
          message: `"${op.id}" is not offerable. --offer is only for creation and configuration ops.`,
        });
      }
      const decoded = Schema.decodeUnknownEither(op.input)(opInput);
      if (Either.isLeft(decoded)) return json(400, { error: "invalid_input", message: decodeReason(decoded.left) });
      const validationError = op.validate?.(decoded.right);
      if (validationError) return json(400, { error: "invalid_input", message: validationError });
      const validatedInput = isPlainRecord(decoded.right) ? decoded.right : {};
      const offer = offerStore.propose({
        op,
        input: validatedInput,
        ...(sessionId ? { sessionId } : {}),
        ...(grant.runId ? { runId: grant.runId } : {}),
      });
      return json(200, {
        offered: true,
        offerId: offer.offerId,
        opId: offer.opId,
        summary: offer.summary,
        offer,
        message: "Offered creation card in Cortex UI for user confirmation.",
      });
    }

    const required = scopeForEffect(op.effect);
    if (!grant.scopes.includes(required)) {
      if (required === "destructive" && grant.kind === "run") {
        tokens.record({ kind: "approval_required", tokenId: grant.id, opId: op.id });
        return json(403, { error: "approval_required", message: `"${op.id}" is destructive; a run token cannot call it without approval.` });
      }
      tokens.record({ kind: "scope_denied", tokenId: grant.id, opId: op.id, required, scopes: grant.scopes });
      return json(403, { error: "scope_denied", requiredScope: required, message: `"${op.id}" needs the "${required}" scope.` });
    }
    const decoded = Schema.decodeUnknownEither(op.input)(opInput);
    if (Either.isLeft(decoded)) return json(400, { error: "invalid_input", message: decodeReason(decoded.left) });
    const validationError = op.validate?.(decoded.right);
    if (validationError) return json(400, { error: "invalid_input", message: validationError });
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
    .get("/api/ops/offers", ({ request }) => handleListOffers(request))
    .post("/api/ops/offers/:offerId/accept", ({ request, params }) => handleAcceptOffer(request, params.offerId), { parse: "none" })
    .post("/api/ops/offers/:offerId/dismiss", ({ request, params }) => handleDismissOffer(request, params.offerId), { parse: "none" })
    .post("/api/ops/:id", ({ request, params }) => handleRun(request, params.id), { parse: "none" })
    .get("/api/ops/*", wrongMethod)
    .all("/api/ops/*", wrongMethod);
}
