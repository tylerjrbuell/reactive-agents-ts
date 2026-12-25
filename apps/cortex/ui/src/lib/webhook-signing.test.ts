import { describe, expect, it } from "bun:test";
import type { TriggerRecord } from "./triggers.js";
import {
  buildWebhookSecretReveal,
  cloneConfigWithoutGeneratedSecret,
  hasGeneratedWebhookSecret,
  webhookSigningMode,
  webhookUnsignedChip,
} from "./webhook-signing.js";

const hook = (config: TriggerRecord["config"], id = "wh-1", kind: TriggerRecord["kind"] = "webhook") =>
  ({ id, kind, name: "Hook", config }) as unknown as TriggerRecord;

describe("webhook signing state", () => {
  it("is signed with a secretRef, unsigned only by explicit opt-in, closed otherwise", () => {
    expect(webhookSigningMode(hook({ webhook: { secretRef: "webhook-wh-1", allowUnsigned: false } }))).toBe("signed");
    expect(webhookSigningMode(hook({ webhookSecretHint: "LEGACY" }))).toBe("signed");
    expect(webhookSigningMode(hook({ webhook: { allowUnsigned: true } }))).toBe("unsigned-opt-in");
    expect(webhookSigningMode(hook({}))).toBe("closed");
    expect(webhookSigningMode(hook({ webhook: { allowUnsigned: false } }))).toBe("closed");
  });

  it("shows a warning chip only for a webhook that is not signed", () => {
    expect(webhookUnsignedChip(hook({ webhook: { secretRef: "X" } }))).toBeNull();
    expect(webhookUnsignedChip(hook({}, "t", "schedule"))).toBeNull();
    expect(webhookUnsignedChip(hook({ webhook: { allowUnsigned: true } }))?.label).toBe("Unsigned");
    expect(webhookUnsignedChip(hook({}))?.label).toBe("No secret");
  });

  it("knows which secrets Cortex generated (and can rotate) versus the user's own", () => {
    expect(hasGeneratedWebhookSecret(hook({ webhook: { secretRef: "webhook-wh-1" } }))).toBe(true);
    expect(hasGeneratedWebhookSecret(hook({ webhook: { secretRef: "NOTION_WEBHOOK_SECRET" } }))).toBe(false);
  });

  it("a clone drops the original's generated secretRef but keeps a user-named one", () => {
    const gen = hook({ webhook: { secretRef: "webhook-wh-1", signatureHeader: "x-sig" } });
    expect(cloneConfigWithoutGeneratedSecret(gen)).toEqual({ webhook: { signatureHeader: "x-sig" } });
    const own = hook({ webhook: { secretRef: "NOTION_WEBHOOK_SECRET" } });
    expect(cloneConfigWithoutGeneratedSecret(own)).toBe(own.config);
  });

  it("builds the one-time dialog content with the header, algorithm and URL path", () => {
    const r = buildWebhookSecretReveal(
      hook({ webhookPath: "/api/triggers/webhook/wh-1", webhook: { signatureHeader: "x-sig", hmacAlgorithm: "sha1" } }),
      "whsec_abc",
    );
    expect(r).toEqual({
      triggerId: "wh-1",
      name: "Hook",
      path: "/api/triggers/webhook/wh-1",
      header: "x-sig",
      algorithm: "sha1",
      secret: "whsec_abc",
    });
    expect(buildWebhookSecretReveal(hook({}), "s").header).toBe("x-cortex-signature-256");
  });
});
