import type { SteeringReceipt, UiStreamEvent } from "@reactive-agents/ui-core";

export type AgentStreamEvent = UiStreamEvent;

export type AgentHookState = "idle" | "streaming" | "completed" | "error";

export interface UseAgentStreamReturn {
  /** Accumulated text output so far (grows as TextDelta events arrive). */
  text: string;
  /** All raw events received since the last run(). */
  events: readonly AgentStreamEvent[];
  /** Current execution status. */
  status: AgentHookState;
  /** Error message if status === "error". */
  error: string | null;
  /** Full output when status === "completed". */
  output: string | null;
  /** Trigger a new run. Cancels any in-progress stream. */
  run: (prompt: string, body?: Record<string, unknown>) => void;
  /** Cancel the active stream. */
  cancel: () => void;
  /** Queue a steering message on the live run; resolves with the framework's `SteeringReceipt`. `no-live-run` unless a `steer` adapter or `steerUrl` was given. */
  steer: (text: string) => Promise<SteeringReceipt>;
}

export interface UseAgentReturn {
  /** Final output when status === "completed". */
  output: string | null;
  /** Whether the agent is currently running. */
  loading: boolean;
  /** Error message if the run failed. */
  error: string | null;
  /** Trigger a run. Resolves on completion. */
  run: (prompt: string, body?: Record<string, unknown>) => Promise<string>;
}
