/**
 * The A2A exchange: discovery, send a task, poll the result.
 *
 * Sources (read 2026-12-03):
 *   - the server answers `GET {base}/.well-known/agent.json` with the Agent
 *     Card and takes JSON-RPC `message/send` and `tasks/get` on its RPC path
 *     (packages/a2a/src/server/http-server.ts);
 *   - the client does the same calls (packages/a2a/src/client/a2a-client.ts,
 *     discovery.ts);
 *   - `A2ATask` has `id` and `status` (packages/a2a/src/types.ts).
 * The server also accepts `tasks/cancel` and `message/stream`; the page that
 * hosts this diagram covers them, and the diagram draws the three-step flow
 * the page introduces.
 */
import { arrow, box, defs, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

interface Step {
  readonly name: string;
  readonly request: string;
  readonly response: string;
}

export const A2A_STEPS: readonly Step[] = [
  { name: "1. Discovery", request: "GET /.well-known/agent.json", response: "AgentCard" },
  { name: "2. Send a task", request: "POST message/send (JSON-RPC)", response: "A2ATask { id, status }" },
  { name: "3. Poll the result", request: "POST tasks/get (JSON-RPC)", response: "A2ATask { id, status }" },
];

/** Rows between two lifelines at `xl` and `xr`, labels centred on `cx`. */
function rows(uid: string, xl: number, xr: number, y0: number, pitch: number): string {
  const cx = (xl + xr) / 2;
  return A2A_STEPS.map((s, i) => {
    const y = y0 + i * pitch;
    return (
      label(cx, y, s.name, "dg-t", "middle") +
      label(cx, y + 18, s.request, "dg-s", "middle") +
      arrow(uid, `M${xl + 3} ${y + 30}H${xr - 4}`) +
      arrow(uid, `M${xr - 3} ${y + 58}H${xl + 4}`) +
      label(cx, y + 77, s.response, "dg-s", "middle")
    );
  }).join("");
}

function wide(): SvgArt {
  const uid = "a2w";
  const out: string[] = [defs(uid, 760, 380)];
  out.push(box(16, 8, 160, 52, { title: "Agent B", sub: "the client" }));
  out.push(box(584, 8, 160, 52, { title: "Agent A", sub: "the server" }));
  out.push(arrow(uid, "M96 61V372", { head: false, dashed: true }), arrow(uid, "M664 61V372", { head: false, dashed: true }));
  out.push(rows(uid, 96, 664, 88, 96));
  return { w: 760, h: 380, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "a2n";
  const out: string[] = [defs(uid, 330, 400)];
  out.push(box(4, 8, 110, 52, { title: "Agent B", sub: "the client" }));
  out.push(box(216, 8, 110, 52, { title: "Agent A", sub: "the server" }));
  out.push(arrow(uid, "M59 61V392", { head: false, dashed: true }), arrow(uid, "M271 61V392", { head: false, dashed: true }));
  out.push(rows(uid, 59, 271, 88, 100));
  return { w: 330, h: 400, body: out.join("") };
}

export const a2aFlow = {
  name: "a2a-flow",
  title: "The A2A flow between two agents",
  desc:
    "Agent B, the client, calls Agent A, the server, three times. It fetches the Agent Card from /.well-known/agent.json, " +
    "sends a task with a message/send JSON-RPC call, and polls the result with tasks/get. The last two return an A2ATask with an id and a status.",
  caption: "Discover the Agent Card, send a task, poll its result with the task id.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "Agent B (the client) calls Agent A (the server) in three steps:",
    ordered: true,
    items: A2A_STEPS.map((s) => `${s.name.replace(/^\d\. /, "")}: \`${s.request}\`, answered with ${s.response.includes("{") ? "an `A2ATask` with an `id` and a `status`" : "the `AgentCard`"}.`),
  } satisfies TextForm,
};
