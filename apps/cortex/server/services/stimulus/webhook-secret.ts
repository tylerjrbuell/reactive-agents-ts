/**
 * Signing policy for webhook Reflexes (`POST /api/triggers/webhook/:id`).
 *
 * A webhook Reflex is signed by default: creating one mints a random HMAC secret, seals it in the
 * Cortex key store under `trigger:<secretRef>` (the id `makeDefaultSecretResolver` reads) and
 * keeps only the `secretRef` name in the trigger config. The plaintext is handed back once, to the
 * caller that created it, and is never written to the config, firings, events or logs. A Reflex
 * accepts unsigned requests only when it carries the explicit `webhook.allowUnsigned` opt-in.
 *
 * Pure policy plus the key-store calls; `triggers.ts` wires it into create, update, rotate and
 * delete, and `webhook-ingress.ts` enforces it per request.
 */
import * as crypto from "node:crypto";
import type { AutonomicsDb } from "../autonomics.js";
import { installedProviderKeyStore } from "../provider-key-store.js";
import { registerRevealedSecrets } from "../secret-scrub.js";
import type { TriggerConfig, TriggerKind } from "../triggers-eval.js";

/** Name (not value) of the secret Cortex generates for webhook Reflex `triggerId`. */
export const generatedWebhookSecretRef = (triggerId: string): string => `webhook-${triggerId}`;

/** Key-store id the ingress resolver reads for `secretRef`. */
const storeIdFor = (secretRef: string): string => `trigger:${secretRef}`;

/** The configured signing secret name (new `webhook.secretRef`, else the legacy hint), if any. */
export function configuredWebhookSecretRef(config: TriggerConfig): string | undefined {
  return config.webhook?.secretRef?.trim() || config.webhookSecretHint?.trim() || undefined;
}

/** How a webhook Reflex treats an incoming request. */
export type WebhookSigningMode = "signed" | "unsigned-opt-in" | "closed";

/** `signed` (secretRef), `unsigned-opt-in` (explicit allowUnsigned) or `closed` (neither: 401). */
export function webhookSigningMode(config: TriggerConfig): WebhookSigningMode {
  if (configuredWebhookSecretRef(config)) return "signed";
  return config.webhook?.allowUnsigned === true ? "unsigned-opt-in" : "closed";
}

/** A 32-byte random secret, hex encoded with a recognisable prefix. */
export const generateWebhookSecret = (): string => `whsec_${crypto.randomBytes(32).toString("hex")}`;

/** Why a secret could not be sealed. */
export interface WebhookSecretError {
  readonly ok: false;
  readonly status: 503;
  readonly code: "secret-store-unavailable";
  readonly error: string;
}

/** Mint a secret for `triggerId`, seal it and return `{ secretRef, secret }`. Never throws. */
export function mintWebhookSecret(
  triggerId: string,
): { readonly ok: true; readonly secretRef: string; readonly secret: string } | WebhookSecretError {
  const store = installedProviderKeyStore();
  const fail = (why: string): WebhookSecretError => ({
    ok: false,
    status: 503,
    code: "secret-store-unavailable",
    error: `Cannot generate a webhook signing secret: ${why}. Nothing was saved; set "webhook.allowUnsigned" to opt in to unsigned requests.`,
  });
  if (!store) return fail("the Cortex key store is not available");
  const secretRef = generatedWebhookSecretRef(triggerId);
  const secret = generateWebhookSecret();
  const put = store.putSecret(storeIdFor(secretRef), secret);
  if (!put.ok) return fail(put.error.message);
  registerRevealedSecrets([secret]);
  return { ok: true, secretRef, secret };
}

/** Remove the secret Cortex generated for `triggerId` (never a user-named one). */
export function removeGeneratedWebhookSecret(triggerId: string): void {
  installedProviderKeyStore()?.removeSecret(storeIdFor(generatedWebhookSecretRef(triggerId)));
}

/** Outcome of {@link applyWebhookSigningPolicy}. */
export type WebhookSigningResult =
  | {
      readonly ok: true;
      readonly config: TriggerConfig;
      /** Plaintext of a freshly minted secret: show it once, never persist it. */
      readonly signingSecret?: string;
      /** A Cortex-generated secret the new config no longer references (remove after the write). */
      readonly discardGenerated?: boolean;
    }
  | WebhookSecretError;

/**
 * Resolve the signing policy for a webhook config being created or updated.
 * - A `secretRef` (or legacy hint) stays as given: the request is verified against it.
 * - `allowUnsigned: true` is the explicit opt-in; a Cortex-generated secret it replaces is dropped.
 * - Otherwise the previous `secretRef` carries over when the patch omitted it, else a new secret is minted.
 * Always persists an explicit `allowUnsigned` boolean once a webhook has no `secretRef`, so the
 * startup migration ({@link markLegacyWebhooksUnsigned}) can never reopen a closed Reflex.
 */
export function applyWebhookSigningPolicy(input: {
  readonly triggerId: string;
  readonly kind: TriggerKind;
  readonly config: TriggerConfig;
  readonly previous?: TriggerConfig | undefined;
}): WebhookSigningResult {
  const { triggerId, kind, config, previous } = input;
  if (kind !== "webhook") return { ok: true, config };
  const wh = config.webhook ?? {};
  const previousRef = previous ? configuredWebhookSecretRef(previous) : undefined;
  const previousGenerated = previousRef === generatedWebhookSecretRef(triggerId);

  if (configuredWebhookSecretRef(config)) {
    const discardGenerated = previousGenerated && configuredWebhookSecretRef(config) !== previousRef;
    return { ok: true, config, ...(discardGenerated ? { discardGenerated } : {}) };
  }
  if (wh.allowUnsigned === true) {
    return { ok: true, config, ...(previousGenerated ? { discardGenerated: true } : {}) };
  }
  if (previousRef) {
    const carried: TriggerConfig = previous?.webhook?.secretRef
      ? { ...config, webhook: { ...wh, secretRef: previous.webhook.secretRef, allowUnsigned: false } }
      : { ...config, webhookSecretHint: previousRef, webhook: { ...wh, allowUnsigned: false } };
    return { ok: true, config: carried };
  }
  const minted = mintWebhookSecret(triggerId);
  if (!minted.ok) return minted;
  return {
    ok: true,
    config: { ...config, webhook: { ...wh, secretRef: minted.secretRef, allowUnsigned: false } },
    signingSecret: minted.secret,
  };
}

/**
 * One-time (idempotent) migration: a webhook row from before signing was required, with no
 * `secretRef`, no legacy hint and no `allowUnsigned` key, is marked `allowUnsigned: true`. It keeps
 * working, but as a visible explicit opt-in (the UI shows a warning chip) rather than by silence.
 * Rows with an explicit `allowUnsigned` (even `false`) are never touched. Returns the count migrated.
 */
export function markLegacyWebhooksUnsigned(db: AutonomicsDb): number {
  const rows = db
    .prepare("SELECT trigger_id, config_json FROM cortex_triggers WHERE kind = 'webhook'")
    .all() as { trigger_id: string; config_json: string }[];
  let migrated = 0;
  for (const row of rows) {
    let config: TriggerConfig;
    try {
      const parsed: unknown = JSON.parse(row.config_json);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      config = parsed as TriggerConfig;
    } catch {
      continue;
    }
    if (configuredWebhookSecretRef(config) || config.webhook?.allowUnsigned !== undefined) continue;
    const next: TriggerConfig = { ...config, webhook: { ...(config.webhook ?? {}), allowUnsigned: true } };
    db.prepare("UPDATE cortex_triggers SET config_json = ? WHERE trigger_id = ?").run(JSON.stringify(next), row.trigger_id);
    migrated += 1;
  }
  return migrated;
}
