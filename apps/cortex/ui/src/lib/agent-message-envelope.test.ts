// Run: bun run repo test apps/cortex/ui/src/lib/agent-message-envelope.test.ts
import { describe, expect, it } from "bun:test";
import {
  agentMessageStatusLabel,
  isAgentMessageText,
  parseAgentMessageEnvelope,
  previewLabelForAgentMessage,
} from "./agent-message-envelope.js";

function fence(attrs: Record<string, string>, body: string): string {
  const a = Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(" ");
  return `<agent_message ${a}>\n${body}\n</agent_message>`;
}

const REFLEX = fence(
  { messageId: "reflex_fire_1", senderId: "reflex", recipientId: "bot", kind: "status", origin: "cortex:reflex:check", trust: "system", hopCount: "0", correlationId: "c1" },
  '[Reflex "Check" · failed]\nrunId: run_abc123\nUse run.get to inspect.',
);
const WORKER = fence(
  { messageId: "w1", senderId: "wrk_1", kind: "handoff", origin: "cortex:bot-worker:pr-reviewer" },
  "[Worker report: PR Reviewer (pr-reviewer) · completed]\nLGTM\nrun.get({ runId: \"run_w9\" })",
);

describe("parseAgentMessageEnvelope", () => {
  it("parses a reflex failure", () => {
    const e = parseAgentMessageEnvelope(REFLEX)!;
    expect(e.source).toBe("reflex");
    expect(e.sourceLabel).toBe('Reflex "Check"');
    expect(e.status).toBe("failed");
    expect(e.runId).toBe("run_abc123");
    expect(e.meta.correlationId).toBe("c1");
    expect(e.meta.hopCount).toBe("0");
    expect(e.body.startsWith("[Reflex")).toBe(false);
    expect(e.partial).toBe(false);
  });

  it("parses a worker report with run id and worker id", () => {
    const e = parseAgentMessageEnvelope(WORKER)!;
    expect(e).toMatchObject({ source: "worker", sourceLabel: "Worker PR Reviewer", status: "completed", workerId: "wrk_1", runId: "run_w9" });
    expect(e.body.split("\n")[0]).toBe("LGTM");
  });

  it("maps worker questions and failures", () => {
    const q = parseAgentMessageEnvelope(fence({ messageId: "w2", senderId: "w", kind: "question", origin: "cortex:bot-worker:x" }, "[Worker question: X (x) · question]\nWhich?"))!;
    expect(q.status).toBe("question");
    const f = parseAgentMessageEnvelope(fence({ messageId: "w3", senderId: "w", origin: "cortex:bot-worker:x" }, "[Worker report: X (x) · failed]\nboom"))!;
    expect(f.status).toBe("failed");
  });

  it("parses peer envelopes", () => {
    const e = parseAgentMessageEnvelope(
      fence({ messageId: "peer_a", senderId: "planner", kind: "question", origin: "cortex:peer-bot:planner" }, "[Peer question from Planner (planner) · reply with peer.reply messageId=peer_a]\nBranch?"),
    )!;
    expect(e).toMatchObject({ source: "peer", sourceLabel: "From Planner", status: "question", body: "Branch?" });
  });

  it("falls back to a system envelope", () => {
    const e = parseAgentMessageEnvelope(fence({ messageId: "x", kind: "handoff" }, "hello"))!;
    expect(e).toMatchObject({ source: "system", status: "handoff", body: "hello" });
  });

  it("returns null for ordinary text", () => {
    expect(parseAgentMessageEnvelope("hello")).toBeNull();
    expect(parseAgentMessageEnvelope("")).toBeNull();
    expect(isAgentMessageText("hi <agent_message")).toBe(false);
  });

  it("tolerates truncated and malformed input without throwing", () => {
    for (const raw of [
      '<agent_message messageId="reflex_fire',
      '<agent_message messageId="reflex_fire_9" senderId="re',
      '<agent_message messageId="reflex_fire_9" origin="cortex:reflex:x">\n[Reflex "X" · comp',
      '<agent_message messageId="m"',
      "<agent_message>",
      '<agent_message messageId="w" origin="cortex:bot-worker:a">\nbody without close\n</agent',
    ]) {
      const e = parseAgentMessageEnvelope(raw);
      expect(e).not.toBeNull();
      expect(e!.partial).toBe(true);
      expect(e!.body).not.toContain("<agent_message");
      expect(e!.body).not.toContain("</agent");
    }
    expect(parseAgentMessageEnvelope('<agent_message messageId="reflex_fire...')!.source).toBe("reflex");
  });
});

describe("previewLabelForAgentMessage", () => {
  it("labels full envelopes", () => {
    expect(previewLabelForAgentMessage(REFLEX)).toStartWith('Reflex "Check" · Failed');
    expect(previewLabelForAgentMessage(WORKER)).toStartWith("Worker PR Reviewer · Completed — LGTM");
  });

  it("never leaks raw XML for truncated previews", () => {
    for (const raw of ['<agent_message messageId="reflex_fire...', '<agent_message messageId="w" origin="cortex:bot-worker:pr', REFLEX.slice(0, 40)]) {
      const label = previewLabelForAgentMessage(raw);
      expect(label).not.toContain("<agent_message");
      expect(label).not.toContain("messageId=");
    }
    expect(previewLabelForAgentMessage('<agent_message messageId="reflex_fire...')).toBe("Reflex");
  });

  it("parses the plain-text run report form (assistant turn, runs.get hint)", () => {
    const failed = parseAgentMessageEnvelope('Alert: Reflex "Check" FAILED [max-iterations] boom\nUse cortex({ op: "runs.get", input: { runId: "run_77" } })')!;
    expect(failed).toMatchObject({ source: "reflex", sourceLabel: 'Reflex "Check"', status: "failed", runId: "run_77" });
    expect(failed.body).not.toContain("runs.get");
    const ok = parseAgentMessageEnvelope('Worker "PR Reviewer" completed (3 iterations)\ncortex({ op: "runs.get", input: { runId: "run_78" } })')!;
    expect(ok).toMatchObject({ source: "worker", status: "completed", runId: "run_78" });
    expect(parseAgentMessageEnvelope('The "build" completed fine.')).toBeNull();
  });

  it("derives status from the body for handoff-kind wake envelopes without a header", () => {
    const f = (origin: string, body: string) => parseAgentMessageEnvelope(fence({ messageId: "m", senderId: "s", kind: "handoff", origin }, body))!.status;
    expect(f("cortex:reflex:x", 'Alert: Reflex "C" FAILED [x] boom')).toBe("failed");
    expect(f("cortex:reflex:x", 'Reflex "C" completed (2 iterations)')).toBe("completed");
    expect(f("cortex:bot-worker:w", "ran FAILED hard")).toBe("failed");
    expect(f("cortex:bot-worker:w", "done · completed")).toBe("completed");
    expect(f("cortex:bot-worker:w", "no outcome stated")).toBe("handoff");
    expect(f("cortex:reflex:x", "no outcome stated")).toBe("handoff");
  });

  it("passes ordinary text through", () => {
    expect(previewLabelForAgentMessage("plain text")).toBe("plain text");
  });

  it("labels statuses", () => {
    expect(agentMessageStatusLabel("failed")).toBe("Failed");
    expect(agentMessageStatusLabel("handoff")).toBe("Handoff");
  });
});
