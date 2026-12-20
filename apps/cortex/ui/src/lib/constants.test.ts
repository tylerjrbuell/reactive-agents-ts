import { describe, it, expect } from "bun:test";
import { CORTEX_SERVER_URL, RECONNECT_DELAYS_MS, WS_BASE, type CortexRuntimeConfig } from "./constants.js";

describe("Cortex UI constants", () => {
  it("RECONNECT_DELAYS_MS is monotonic backoff ladder", () => {
    expect(RECONNECT_DELAYS_MS.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < RECONNECT_DELAYS_MS.length; i++) {
      expect(RECONNECT_DELAYS_MS[i]).toBeGreaterThanOrEqual(RECONNECT_DELAYS_MS[i - 1]!);
    }
  });

  it("exposes default server and websocket base URLs", () => {
    expect(CORTEX_SERVER_URL).toMatch(/^https?:\/\//);
    expect(WS_BASE).toMatch(/^wss?:\/\//);
  });

  it("honours globalThis.__CORTEX_CONFIG__ overrides for desktop shells", async () => {
    const g = globalThis as { __CORTEX_CONFIG__?: CortexRuntimeConfig };
    const prev = g.__CORTEX_CONFIG__;
    g.__CORTEX_CONFIG__ = { apiBase: "http://127.0.0.1:4999/", wsBase: "ws://127.0.0.1:4999/" };
    try {
      const mod = await import(`./constants.js?desktop-test=${Date.now()}`);
      expect(mod.CORTEX_SERVER_URL).toBe("http://127.0.0.1:4999");
      expect(mod.WS_BASE).toBe("ws://127.0.0.1:4999");
    } finally {
      if (prev === undefined) delete g.__CORTEX_CONFIG__;
      else g.__CORTEX_CONFIG__ = prev;
    }
  });
});
