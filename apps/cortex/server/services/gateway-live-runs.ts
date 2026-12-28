/**
 * gateway-live-runs.ts — the gateway runs executing in this process right now, by run id, so
 * `POST /api/runs/:runId/steer` and `/stop` reach a gateway-managed (cron, heartbeat, manual Run now,
 * Reflex) run, plus the one settle path that sends a finished run to its post-run handler.
 */
import type { SteeringReceipt } from "@reactive-agents/runtime";
import { notifyGatewayRunCompleted, type GatewayRunCompletedOutcome } from "./gateway-run-outcome.js";

/** Which autonomous entrypoint started a gateway run. */
export type GatewayRunSource = "cron" | "heartbeat" | "manual" | "reflex";

/** The slice of a built agent a live gateway run needs: `ReactiveAgent.steer` and `stop`. */
export interface LiveGatewayAgent {
  readonly steer: (runId: string, text: string) => SteeringReceipt;
  readonly stop: (reason?: string) => Promise<void>;
}

/** Result of steering by run id: `live: false` when no gateway run with that id is executing. */
export type LiveGatewaySteerOutcome =
  | { readonly live: false }
  | { readonly live: true; readonly receipt: SteeringReceipt };

/** The shared post-run handler as the gateway manager calls it. */
export type GatewayRunDeliverySink = (
  outcome: GatewayRunCompletedOutcome,
  ctx: { readonly agentName: string; readonly source: GatewayRunSource },
) => void | Promise<void>;

/** Registry of live gateway runs (added when the agent is built; removed when the run ends or is disposed). */
export class GatewayLiveRuns {
  private readonly runs = new Map<string, LiveGatewayAgent>();

  add(runId: string, agent: LiveGatewayAgent): void {
    this.runs.set(runId, agent);
  }

  remove(runId: string): void {
    this.runs.delete(runId);
  }

  isLive(runId: string): boolean {
    return this.runs.has(runId);
  }

  steer(runId: string, text: string): LiveGatewaySteerOutcome {
    const agent = this.runs.get(runId);
    return agent ? { live: true, receipt: agent.steer(runId, text) } : { live: false };
  }

  async stop(runId: string, reason: string): Promise<boolean> {
    const agent = this.runs.get(runId);
    if (!agent) return false;
    await agent.stop(reason);
    return true;
  }
}

/**
 * Settle a finished run exactly once through exactly one handler: the caller's own `onRunCompleted`
 * (Reflex routes it through the shared handler itself), else the shared post-run `sink`.
 */
export function settleGatewayRun(
  onRunCompleted: ((outcome: GatewayRunCompletedOutcome) => void | Promise<void>) | undefined,
  sink: GatewayRunDeliverySink | null,
  ctx: { readonly agentName: string; readonly source: GatewayRunSource },
  outcome: GatewayRunCompletedOutcome,
): void {
  if (onRunCompleted) {
    notifyGatewayRunCompleted(onRunCompleted, outcome, ctx.agentName);
    return;
  }
  if (sink) notifyGatewayRunCompleted((o) => sink(o, ctx), outcome, ctx.agentName);
}
