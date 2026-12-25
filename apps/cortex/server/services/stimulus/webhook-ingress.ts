/**
 * Generic `WebhookIngress` handler (`POST /api/triggers/webhook/:id`).
 *
 * Declaratively supports:
 * - Handshake challenges (`challengeField`, e.g. Notion `verification_token`, Slack `challenge`)
 * - Constant-time HMAC verification (`signatureHeader`, `hmacAlgorithm`, `secretRef`)
 * - Event type extraction (`eventTypePath`)
 * - Unified `Stimulus` emission + matcher/flow-control evaluation + `cortex_trigger_firings` log
 */
import * as crypto from "node:crypto";
import { Effect } from "effect";
import type { AutonomicsDb } from "../autonomics.js";
import { emitResourceChanged } from "../resource-events.js";
import {
  evaluateMatchers,
  renderTriggerPromptTemplate,
  resolveDotPath,
  type TriggerOutcome,
  type TriggerRecord,
} from "../triggers-eval.js";
import { getTrigger, listTriggerFirings, recordTriggerFiring } from "../triggers.js";
import {
  makeDefaultSecretResolver,
  mintStimulusId,
  scrubStimulusOutput,
  type SecretResolver,
  type Stimulus,
} from "./types.js";

export interface WebhookIngressOptions {
  readonly secretResolver?: SecretResolver | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly onStimulus?: ((stimulus: Stimulus) => void) | undefined;
}

export type WebhookIngressResponse =
  | { readonly status: 200; readonly body: Readonly<Record<string, unknown>> }
  | { readonly status: 400 | 401 | 404; readonly body: { readonly ok: false; readonly error: string; readonly code: string } };

function verifyHmacSignature(params: {
  readonly rawBody: string;
  readonly providedHeader: string | null;
  readonly secret: string;
  readonly algorithm: "sha256" | "sha1" | "sha512";
  readonly prefix?: string | undefined;
}): boolean {
  if (!params.providedHeader) return false;
  let provided = params.providedHeader.trim();
  const explicitPrefix = params.prefix?.trim();
  if (explicitPrefix && provided.startsWith(explicitPrefix)) {
    provided = provided.slice(explicitPrefix.length);
  } else {
    provided = provided.replace(/^(sha256|sha1|sha512)=/i, "");
  }
  const expected = crypto.createHmac(params.algorithm, params.secret).update(params.rawBody).digest("hex");
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Handle an incoming webhook HTTP request for trigger `:id`. */
export function handleWebhookIngress(
  db: AutonomicsDb,
  triggerId: string,
  rawBody: string,
  headers: Headers,
  opts: WebhookIngressOptions = {},
): Effect.Effect<WebhookIngressResponse, never> {
  return Effect.gen(function* () {
    const trigger: TriggerRecord | null = yield* getTrigger(db, triggerId);
    if (!trigger) {
      return {
        status: 404 as const,
        body: { ok: false as const, error: `Trigger "${triggerId}" not found.`, code: "not-found" },
      };
    }
    if (trigger.kind !== "webhook") {
      return {
        status: 400 as const,
        body: { ok: false as const, error: `Trigger "${triggerId}" is not a webhook trigger.`, code: "not-webhook" },
      };
    }

    let parsed: unknown;
    try {
      parsed = rawBody.trim() ? JSON.parse(rawBody) : {};
    } catch {
      return {
        status: 400 as const,
        body: { ok: false as const, error: "Webhook payload must be valid JSON.", code: "invalid-json" },
      };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        status: 400 as const,
        body: { ok: false as const, error: "Webhook payload must be a JSON object.", code: "invalid-json" },
      };
    }
    const payload = parsed as Record<string, unknown>;
    const whCfg = trigger.config.webhook;

    // 1) Declarative challenge handshake (e.g. Notion verification_token or Slack challenge)
    const challengeField = whCfg?.challengeField?.trim();
    if (challengeField && typeof payload[challengeField] === "string" && payload[challengeField].length > 0) {
      return {
        status: 200 as const,
        body: {
          ok: true,
          challenge: true,
          [challengeField]: payload[challengeField],
          tokensUsed: 0,
        },
      };
    }

    // 2) Declarative HMAC signature verification
    const secretResolver = opts.secretResolver ?? makeDefaultSecretResolver(opts.env);
    const secretRef = whCfg?.secretRef?.trim() || trigger.config.webhookSecretHint?.trim();
    const resolvedSecret = secretRef ? secretResolver(secretRef) : undefined;
    // Signed by default: a request is verified against its secret, or accepted unsigned only when
    // the Reflex explicitly opted in (`allowUnsigned`). Neither is a 401, never a silent accept.
    const signature: "verified" | "unsigned-opt-in" = secretRef ? "verified" : "unsigned-opt-in";
    if (!secretRef && whCfg?.allowUnsigned !== true) {
      return {
        status: 401 as const,
        body: {
          ok: false as const,
          error: "This webhook requires a signature and has no signing secret configured. Rotate its secret, or opt in to unsigned requests.",
          code: "unsigned-not-allowed",
        },
      };
    }
    if (secretRef) {
      if (!resolvedSecret) {
        return {
          status: 401 as const,
          body: { ok: false as const, error: `Signing secret "${secretRef}" is not configured.`, code: "missing-secret" },
        };
      }
      const sigHeader = whCfg?.signatureHeader?.trim() || trigger.config.webhookSigningHeader?.trim() || "x-cortex-signature-256";
      const valid = verifyHmacSignature({
        rawBody,
        providedHeader: headers.get(sigHeader),
        secret: resolvedSecret,
        algorithm: whCfg?.hmacAlgorithm ?? "sha256",
        prefix: whCfg?.signaturePrefix,
      });
      if (!valid) {
        return {
          status: 401 as const,
          body: { ok: false as const, error: `Invalid HMAC signature in "${sigHeader}".`, code: "invalid-signature" },
        };
      }
    }

    // 3) Extract event type (header -> JSON dot-path -> default eventName), evaluate matchers/flow-control, log firing, emit Stimulus
    const now = Date.now();
    const headerEventType = whCfg?.eventTypeHeader?.trim()
      ? headers.get(whCfg.eventTypeHeader.trim())?.trim()
      : undefined;
    const rawEventType = whCfg?.eventTypePath?.trim()
      ? resolveDotPath(payload, whCfg.eventTypePath.trim())
      : undefined;
    const eventName =
      headerEventType && headerEventType.length > 0
        ? headerEventType
        : typeof rawEventType === "string" && rawEventType.trim()
          ? rawEventType.trim()
          : whCfg?.eventName?.trim() || "webhook.received";

    const cleanPayload = scrubStimulusOutput(payload);
    const promptEval = renderTriggerPromptTemplate(trigger.promptTemplate, {
      eventName,
      payload: cleanPayload,
      trigger: { id: trigger.id, name: trigger.name, kind: trigger.kind, autonomicId: trigger.autonomicId },
      nowIso: new Date(now).toISOString(),
    });
    const dedupeKey = trigger.flowControl.dedupeKeyTemplate?.trim()
      ? renderTriggerPromptTemplate(trigger.flowControl.dedupeKeyTemplate.trim(), {
          eventName,
          payload: cleanPayload,
          trigger: { id: trigger.id, name: trigger.name, kind: trigger.kind, autonomicId: trigger.autonomicId },
          nowIso: new Date(now).toISOString(),
        }).rendered
      : undefined;

    let outcome: TriggerOutcome = "matched";
    let reason =
      signature === "verified"
        ? `Webhook "${eventName}" verified and matched trigger "${trigger.name}".`
        : `Webhook "${eventName}" unsigned, accepted by opt-in (allowUnsigned) and matched trigger "${trigger.name}".`;

    if (!trigger.enabled) {
      outcome = "disabled";
      reason = "Trigger is paused (enabled: false).";
    } else {
      const matcherRes = evaluateMatchers(trigger.matchers, cleanPayload);
      if (!matcherRes.matched) {
        outcome = "suppressed";
        reason = `Matcher failed (${trigger.matchers.logic.toUpperCase()}): ${matcherRes.failedConditions.join("; ")}`;
      } else if (dedupeKey) {
        const recent = yield* listTriggerFirings(db, { triggerId: trigger.id, limit: 50 });
        if (recent.some((f) => f.outcome === "matched" && !f.simulated && f.dedupeKey === dedupeKey)) {
          outcome = "deduped";
          reason = `Suppressed by dedupe key "${dedupeKey}".`;
        }
      }
    }

    const firing = yield* recordTriggerFiring(db, {
      triggerId: trigger.id,
      autonomicId: trigger.autonomicId,
      outcome,
      reason: scrubStimulusOutput(reason),
      eventName,
      ...(dedupeKey ? { dedupeKey } : {}),
      renderedPrompt: scrubStimulusOutput(promptEval.rendered),
      simulated: false,
      createdAt: now,
    });

    const stimulus: Stimulus = {
      id: mintStimulusId("wh"),
      triggerId: trigger.id,
      autonomicId: trigger.autonomicId,
      transport: "webhook",
      eventName,
      existingFiringId: firing.id,
      payload: cleanPayload,
      receivedAt: now,
      tokensUsed: 0,
    };

    if (outcome === "matched") {
      opts.onStimulus?.(stimulus);
    }
    emitResourceChanged("autonomics", "trigger-firing", trigger.id);

    return {
      status: 200 as const,
      body: scrubStimulusOutput({
        ok: true,
        firingId: firing.id,
        triggerId: trigger.id,
        autonomicId: trigger.autonomicId,
        outcome,
        signature,
        reason: firing.reason,
        eventName,
        tokensUsed: 0,
      }),
    };
  });
}
