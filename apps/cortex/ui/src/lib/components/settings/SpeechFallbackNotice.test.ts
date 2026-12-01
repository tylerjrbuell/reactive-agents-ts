/** Server-render of the CPU-fallback notice in Settings · Voice. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "SpeechFallbackNotice.svelte");
const fallback = {
  from: "cuda",
  reason: "GPU container failed to start (NVIDIA driver/library mismatch?). Running on CPU.",
  fix: "Reboot, then run `sudo nvidia-ctk cdi generate --output=/var/run/cdi/nvidia.yaml`, then press Retry on GPU.",
};
const render = async (over: Record<string, unknown> = {}) =>
  (await renderComponent(file, { fallback, canRetry: true, busy: false, onretry: () => undefined, oncopy: () => undefined, ...over })).replace(/<!--[^]*?-->/g, "");

describe("SpeechFallbackNotice", () => {
  test("shows why, the fix, the Retry on GPU button and a copy button", async () => {
    const html = await render();
    expect(html).toContain("GPU container failed to start (NVIDIA driver/library mismatch?). Running on CPU.");
    expect(html).toContain("sudo nvidia-ctk cdi generate --output=/var/run/cdi/nvidia.yaml");
    expect(html).toContain("Retry on GPU");
    expect(html).toContain("Copy command");
    expect(html).toContain('role="status"');
  });

  test("no Retry button while a retry is not possible; no copy button without a command", async () => {
    const html = await render({ canRetry: false, fallback: { ...fallback, fix: "Reboot." } });
    expect(html).not.toContain("Retry on GPU");
    expect(html).not.toContain("Copy command");
  });
});
