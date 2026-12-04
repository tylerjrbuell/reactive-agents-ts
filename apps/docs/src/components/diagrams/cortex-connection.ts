/**
 * How an agent process reaches Cortex: events go over a WebSocket, are
 * stored, and are fanned out to the browser.
 *
 * Sources (read 2026-12-03):
 *   - `.withCortex()` on the builder (packages/runtime/src/builder.ts); the
 *     reporter dials `/ws/ingest` (packages/runtime/src/cortex-reporter.ts);
 *   - the server routes `.ws("/ws/ingest")` and `.ws("/ws/live/:agentId")`
 *     (apps/cortex/server/index.ts), REST history under `/api/runs`
 *     (apps/cortex/server/api/runs.ts), default port 4321;
 *   - `CortexIngestService` stores each event (`insertEvent`) and calls
 *     `CortexEventBridge.broadcast`, which feeds the live sockets
 *     (apps/cortex/server/services/ingest-service.ts, event-bridge.ts).
 * The text diagram this replaces also drew a dev-server URL for the UI;
 * that is a development detail and is left to the prose around it.
 */
import { arrow, box, defs, frame, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

function wide(): SvgArt {
  const uid = "cow";
  const out: string[] = [defs(uid, 760, 300)];
  out.push(frame(8, 20, 190, 120, { title: "Your agent process" }));
  out.push(box(24, 64, 158, 60, { title: ".withCortex()", mono: true, sub: "the builder option" }));
  // The 70 px gap between the two frames is too narrow for this text beside the
  // arrow, so it sits under the agent frame; naming the direction ties it to
  // the arrow.
  out.push(label(8, 164, "Agent to server:"));
  out.push(label(8, 181, "WebSocket, best-effort"));
  out.push(arrow(uid, "M183 94H253"));
  out.push(frame(240, 20, 512, 268, { title: "Cortex server", sub: "port 4321" }));
  out.push(box(256, 64, 150, 56, { title: "/ws/ingest", mono: true, sub: "receives events" }));
  out.push(arrow(uid, "M407 92H427"));
  out.push(box(430, 64, 172, 56, { title: "CortexIngestService", mono: true, sub: "stores each event" }));
  out.push(arrow(uid, "M603 92H627"));
  out.push(box(630, 64, 106, 56, { title: "SQLite", sub: "run history" }));
  out.push(arrow(uid, "M516 121V145H342V167"));
  out.push(box(256, 170, 172, 56, { title: "CortexEventBridge", mono: true, sub: "broadcast()" }));
  out.push(arrow(uid, "M429 198H449"));
  out.push(box(452, 170, 160, 56, { title: "/ws/live/:agentId", mono: true, sub: "fans out events" }));
  out.push(arrow(uid, "M613 198H637"));
  out.push(box(640, 170, 96, 56, { title: "Browser", sub: "Cortex UI", kind: "accent" }));
  out.push(box(256, 238, 300, 40, { title: "/api/runs", mono: true, sub: "REST history of stored runs", kind: "ghost" }));
  return { w: 760, h: 300, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "con";
  const out: string[] = [defs(uid, 330, 568)];
  out.push(box(40, 8, 250, 56, { title: ".withCortex()", mono: true, sub: "in your agent process" }));
  out.push(arrow(uid, "M165 65V105"));
  out.push(label(176, 89, "WebSocket, best-effort"));
  out.push(frame(4, 108, 322, 452, { title: "Cortex server", sub: "port 4321" }));
  out.push(box(20, 144, 290, 48, { title: "/ws/ingest", mono: true, sub: "receives events" }));
  out.push(arrow(uid, "M165 193V209"));
  out.push(box(20, 210, 290, 56, { title: "CortexIngestService", mono: true, sub: "stores each event in SQLite" }));
  out.push(arrow(uid, "M165 267V283"));
  out.push(box(20, 284, 290, 56, { title: "CortexEventBridge", mono: true, sub: "broadcast()" }));
  out.push(arrow(uid, "M165 341V357"));
  out.push(box(20, 358, 290, 48, { title: "/ws/live/:agentId", mono: true, sub: "fans out events" }));
  out.push(arrow(uid, "M165 407V423"));
  out.push(box(20, 424, 290, 56, { title: "Browser", sub: "the Cortex UI", kind: "accent" }));
  out.push(box(20, 498, 290, 48, { title: "/api/runs", mono: true, sub: "REST history of stored runs", kind: "ghost" }));
  return { w: 330, h: 568, body: out.join("") };
}

export const cortexConnection = {
  name: "cortex-connection",
  title: "How your agent connects to Cortex",
  desc:
    "An agent built with withCortex sends its events over a best-effort WebSocket to the Cortex server on port 4321. " +
    "The ingest route hands each event to CortexIngestService, which stores it in SQLite and passes it to CortexEventBridge. " +
    "The bridge broadcasts to the live route, which feeds the browser UI. A separate /api/runs route serves stored run history.",
  caption: "Your agent sends events over a WebSocket; Cortex stores them and shows them live.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "Your agent process and Cortex talk only over a WebSocket:",
    ordered: true,
    items: [
      "An agent built with `.withCortex()` sends its events to the Cortex server (port 4321 by default) over a best-effort WebSocket.",
      "The `/ws/ingest` route hands each event to `CortexIngestService`, which stores it in SQLite.",
      "`CortexEventBridge` broadcasts the event to the live route, `/ws/live/:agentId`, which feeds the browser UI.",
      "`/api/runs` serves the stored run history over REST.",
    ],
  } satisfies TextForm,
};
