import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  deriveComposerSteerMode,
  isFinishedWorkerStatus,
  type ChatWorkerContext,
} from "./chat-live-steer.js";
import { continueBotWorkerApi, steerBotWorkerApi } from "./bot-workers.js";

const runningWorker: ChatWorkerContext = {
  botId: "bot-crypto",
  workerId: "w-btc",
  slug: "crypto-btc",
  name: "Crypto BTC",
  status: "running",
};

const completedWorker: ChatWorkerContext = {
  ...runningWorker,
  status: "completed",
};

describe("deriveComposerSteerMode (Item 221 Slice B)", () => {
  it("exposes live Steer button and queue routing while a regular or home chat turn is sending", () => {
    const mode = deriveComposerSteerMode({
      sending: true,
      backgroundActiveCount: 0,
      hasText: true,
      isSlash: false,
    });
    expect(mode.showSteerButton).toBe(true);
    expect(mode.steerButtonLabel).toBe("Steer");
    expect(mode.submitAction).toBe("queue");
    expect(mode.contextBadge).toBeNull();
  });

  it("exposes background-active Steer awareness when idle with background workers or processes running", () => {
    const mode = deriveComposerSteerMode({
      sending: false,
      backgroundActiveCount: 2,
      hasText: true,
      isSlash: false,
    });
    expect(mode.showSteerButton).toBe(true);
    expect(mode.steerButtonLabel).toBe("Steer");
    expect(mode.submitAction).toBe("send");
    expect(mode.contextBadge).toEqual({
      kind: "background-active",
      label: "2 background tasks running",
      detail: "Click Steer to redirect or Enter to send",
    });
  });

  it("hides Steer button for slash commands and empty text", () => {
    expect(
      deriveComposerSteerMode({
        sending: true,
        backgroundActiveCount: 1,
        hasText: true,
        isSlash: true,
      }).showSteerButton,
    ).toBe(false);
    expect(
      deriveComposerSteerMode({
        sending: true,
        backgroundActiveCount: 1,
        hasText: false,
        isSlash: false,
      }).showSteerButton,
    ).toBe(false);
  });

  it("routes running worker drill-in messages directly to steer-worker", () => {
    const mode = deriveComposerSteerMode({
      sending: true,
      backgroundActiveCount: 1,
      workerContext: runningWorker,
      hasText: true,
      isSlash: false,
    });
    expect(mode.showSteerButton).toBe(true);
    expect(mode.steerButtonLabel).toBe("Steer subagent");
    expect(mode.submitAction).toBe("steer-worker");
    expect(mode.placeholder).toBe("Steer crypto-btc…");
    expect(mode.contextBadge?.kind).toBe("worker-running");
  });

  it("routes finished worker drill-in follow-ups to continue-worker with preserved context badge", () => {
    for (const status of ["completed", "failed", "stopped"] as const) {
      expect(isFinishedWorkerStatus(status)).toBe(true);
      const mode = deriveComposerSteerMode({
        sending: false,
        backgroundActiveCount: 0,
        workerContext: { ...completedWorker, status },
        hasText: true,
        isSlash: false,
      });
      expect(mode.submitAction).toBe("continue-worker");
      expect(mode.placeholder).toBe("Continue crypto-btc…");
      expect(mode.contextBadge).toEqual({
        kind: "worker-continue",
        label: "Continuing subagent context",
        detail: "Preserves crypto-btc history and tool results",
      });
    }
  });
});

describe("worker steer & continue HTTP clients", () => {
  it("posts to /api/autonomics/:id/workers/:workerId/steer", async () => {
    let seenUrl = "";
    let seenBody = "";
    const res = await steerBotWorkerApi("bot-1", "w-1", "check volume", "http://cortex.test", async (input, init) => {
      seenUrl = input;
      seenBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({ accepted: true, id: "st-1", workerId: "w-1", subAgentId: "sub-1", target: "runtime-child" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    expect(seenUrl).toBe("http://cortex.test/api/autonomics/bot-1/workers/w-1/steer");
    expect(JSON.parse(seenBody)).toEqual({ text: "check volume" });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.id).toBe("st-1");
  });

  it("posts to /api/autonomics/:id/workers/:workerId/continue and preserves live/seeded metadata", async () => {
    let seenUrl = "";
    const res = await continueBotWorkerApi("bot-1", "w-1", "add RSI", "http://cortex.test", async (input) => {
      seenUrl = input;
      return new Response(
        JSON.stringify({
          ok: true,
          mode: "live-snapshot",
          resumedLive: true,
          worker: {
            id: "w-1",
            parentBotId: "bot-1",
            name: "BTC",
            slug: "btc",
            sessionId: "s-1",
            status: "completed",
            provider: "test",
            model: "test-model",
            toolPosture: "explicit",
            costUsd: 0,
            createdAt: 1,
            lastActiveAt: 2,
          },
          sessionId: "s-1",
          continuedFrom: "sub-1",
          started: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    expect(seenUrl).toBe("http://cortex.test/api/autonomics/bot-1/workers/w-1/continue");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.mode).toBe("live-snapshot");
      expect(res.data.resumedLive).toBe(true);
    }
  });
});

describe("ChatPanel & BotHomeChatTab Slice B structural invariants", () => {
  const uiRoot = resolve(import.meta.dir);

  it("keeps ChatPanel.svelte <= 700 LOC and wires live-steer + workerContext cleanly", () => {
    const src = readFileSync(resolve(uiRoot, "components/ChatPanel.svelte"), "utf8");
    const lines = src.split("\n").length;
    expect(lines).toBeLessThanOrEqual(700);
    expect(src).toContain("deriveComposerSteerMode");
    expect(src).toContain("workerContext");
  });

  it("wires activeWorker context from BotHomeChatTab.svelte into ChatPanel.svelte", () => {
    const src = readFileSync(resolve(uiRoot, "components/autonomics/BotHomeChatTab.svelte"), "utf8");
    expect(src).toContain("workerContext={activeWorker");
  });

  it("renders calm Bench-styled live steer button and context strip without native title=", () => {
    const src = readFileSync(resolve(uiRoot, "components/chat/ChatComposer.svelte"), "utf8");
    expect(src).toContain('data-testid="composer-live-steer-btn"');
    expect(src).toContain('data-testid="composer-steer-context"');
    expect(src).not.toMatch(/\btitle=/);
  });
});
