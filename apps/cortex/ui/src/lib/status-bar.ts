/**
 * Pure formatting helper for Cortex's slim 24px desktop-grade bottom status bar.
 */
import type { WsStatus } from "./stores/ws-client.js";

export interface StatusBarInput {
  readonly wsStatus: WsStatus;
  readonly running: number;
  readonly model?: string | null | undefined;
  readonly totalTokens?: number | null | undefined;
  readonly costUsd?: number | null | undefined;
}

export interface StatusBarView {
  readonly wsTone: "ok" | "warn" | "bad";
  readonly wsLabel: string;
  readonly runLabel: string;
  readonly modelLabel: string;
  readonly tokenLabel: string;
  readonly costLabel: string;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tok`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tok`;
  return `${Math.round(tokens)} tok`;
}

function formatCompactCost(costUsd: number): string {
  if (costUsd <= 0) return "";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

/** Build the compact status-bar view model for the 24px app footer. */
export function statusBarSummary(input: StatusBarInput): StatusBarView {
  const wsTone: "ok" | "warn" | "bad" =
    input.wsStatus === "disconnected"
      ? "bad"
      : input.wsStatus === "reconnecting"
        ? "warn"
        : "ok";

  const wsLabel =
    input.wsStatus === "disconnected"
      ? "Offline"
      : input.wsStatus === "reconnecting"
        ? "Reconnecting"
        : "Connected";

  const runLabel = input.running > 0 ? `${input.running} running` : "Idle";
  const modelLabel = input.model?.trim() || "";
  const tokenLabel =
    typeof input.totalTokens === "number" && Number.isFinite(input.totalTokens) && input.totalTokens > 0
      ? formatCompactTokens(input.totalTokens)
      : "";
  const costLabel =
    typeof input.costUsd === "number" && Number.isFinite(input.costUsd) && input.costUsd > 0
      ? formatCompactCost(input.costUsd)
      : "";

  return {
    wsTone,
    wsLabel,
    runLabel,
    modelLabel,
    tokenLabel,
    costLabel,
  };
}
