/**
 * Signing state of a webhook Reflex, as the UI shows it. Mirrors the server policy
 * (`server/services/stimulus/webhook-secret.ts`): a `secretRef` means signed, an explicit
 * `allowUnsigned` means unsigned by opt-in, and neither is closed (the server answers 401).
 */
import type { TriggerRecord } from "./triggers.js";

/** How a webhook Reflex treats an incoming request. */
export type WebhookSigningMode = "signed" | "unsigned-opt-in" | "closed";

/** Header the signature is read from when the Reflex does not name one. */
export const DEFAULT_WEBHOOK_SIGNATURE_HEADER = "x-cortex-signature-256";

type SigningInput = Pick<TriggerRecord, "kind" | "config">;

/** The configured secret name (`webhook.secretRef`, else the legacy hint), if any. */
export function webhookSecretRef(trigger: SigningInput): string | undefined {
  return trigger.config.webhook?.secretRef?.trim() || trigger.config.webhookSecretHint?.trim() || undefined;
}

/** Secret name Cortex generates for webhook Reflex `triggerId` (the user never types it). */
export const generatedWebhookSecretRef = (triggerId: string): string => `webhook-${triggerId}`;

/** True when the secret behind the Reflex is one Cortex generated, so Cortex can rotate it. */
export function hasGeneratedWebhookSecret(trigger: SigningInput & { readonly id: string }): boolean {
  return webhookSecretRef(trigger) === generatedWebhookSecretRef(trigger.id);
}

/** The config for a clone: the original's Cortex-generated secret is dropped, so the copy gets its own on save. */
export function cloneConfigWithoutGeneratedSecret(
  trigger: Pick<TriggerRecord, "id" | "kind" | "config">,
): TriggerRecord["config"] {
  if (!hasGeneratedWebhookSecret(trigger) || !trigger.config.webhook) return trigger.config;
  const { secretRef: _ref, ...webhook } = trigger.config.webhook;
  return { ...trigger.config, webhook };
}

/** `signed`, `unsigned-opt-in` or `closed`. */
export function webhookSigningMode(trigger: SigningInput): WebhookSigningMode {
  if (webhookSecretRef(trigger)) return "signed";
  return trigger.config.webhook?.allowUnsigned === true ? "unsigned-opt-in" : "closed";
}

/** Chip text for a Reflex that is not signed; null for a signed or non-webhook Reflex. */
export function webhookUnsignedChip(trigger: SigningInput): { readonly label: string; readonly hint: string } | null {
  if (trigger.kind !== "webhook") return null;
  const mode = webhookSigningMode(trigger);
  if (mode === "signed") return null;
  return mode === "unsigned-opt-in"
    ? {
        label: "Unsigned",
        hint: "Accepts any POST to its URL. Anyone who can reach this server can trigger it. Turn off Allow unsigned requests to sign it.",
      }
    : {
        label: "No secret",
        hint: "Has no signing secret and has not opted in to unsigned requests, so every request is refused. Rotate its secret to fix.",
      };
}

/** What the one-time secret dialog shows. Lives in memory only, never stored or logged. */
export interface WebhookSecretReveal {
  readonly triggerId: string;
  readonly name: string;
  readonly path: string;
  readonly header: string;
  readonly algorithm: string;
  readonly secret: string;
}

/** Build the dialog content for a Reflex whose secret was just generated. */
export function buildWebhookSecretReveal(trigger: TriggerRecord, secret: string): WebhookSecretReveal {
  return {
    triggerId: trigger.id,
    name: trigger.name,
    path: trigger.config.webhookPath || `/api/triggers/webhook/${trigger.id}`,
    header:
      trigger.config.webhook?.signatureHeader?.trim() ||
      trigger.config.webhookSigningHeader?.trim() ||
      DEFAULT_WEBHOOK_SIGNATURE_HEADER,
    algorithm: trigger.config.webhook?.hmacAlgorithm ?? "sha256",
    secret,
  };
}
