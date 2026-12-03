/**
 * Gateway and channels: how an incoming event becomes (or does not become) an
 * agent run, and how a channel reply goes back.
 *
 * Sources (read 2026-12-02):
 *   - event sources with an emitter: heartbeat and cron
 *     (packages/gateway/src/services/scheduler-service.ts), webhook
 *     (packages/gateway/src/adapters/*), channel
 *     (packages/channels/src/services/channel-service.ts). `GatewayEvent.source`
 *     also allows "a2a" and "state-change"; nothing emits them, so they are
 *     not drawn.
 *   - `processEvent` evaluates the policies in priority order, first decision
 *     wins, default execute (packages/gateway/src/services/policy-engine.ts);
 *     priorities are the `priority` fields in packages/gateway/src/policies/*.
 *   - what each decision does to a channel message: execute runs the agent,
 *     queue defers it, anything else does not run
 *     (packages/runtime/src/agent/gateway-driver.ts).
 *   - replies through native adapters are sent by `ChannelService`
 *     (packages/channels/src/services/channel-service.ts).
 * The text diagram this replaces also listed an "AuditLog" stage and an A2A
 * source; the gateway package has neither.
 */
import { arrow, box, defs, frame, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

export const SOURCES: readonly string[] = ["Heartbeat", "Cron schedule", "Webhook", "Channel message"];

/** Built-in policies: [priority, name]. Lower priority is evaluated first. */
export const POLICIES: ReadonlyArray<readonly [number, string]> = [
  [5, "access control"],
  [10, "adaptive heartbeat"],
  [20, "cost budget"],
  [30, "rate limit"],
  [50, "event merging"],
];

interface Outcome {
  readonly title: string;
  readonly lines: readonly [string, string];
  readonly line: string;
  readonly accent?: boolean;
}

const OUTCOMES: readonly Outcome[] = [
  { title: "Agent run", lines: ["on execute:", "the model is called"], line: "on execute: the model is called", accent: true },
  { title: "Deferred", lines: ["on queue:", "runs later"], line: "on queue: runs later" },
  { title: "No run", lines: ["on skip, merge", "or escalate"], line: "on skip, merge or escalate" },
];

/** The policy list inside the engine frame; `x` is the frame's left edge. */
function policyRows(x: number, y: number): string {
  return (
    label(x + 14, y + 40, "priority order, low first") +
    POLICIES.map(([p, name], i) => label(x + 42, y + 62 + i * 22, String(p), "dg-s dg-mono", "end") + label(x + 52, y + 62 + i * 22, name, "dg-s dg-ink")).join("") +
    label(x + 14, y + 182, "first decision wins;") +
    label(x + 14, y + 199, "no decision: execute")
  );
}

function wide(): SvgArt {
  const uid = "gww";
  const out: string[] = [defs(uid, 760, 336)];
  out.push(label(16, 22, "Event sources"));
  SOURCES.forEach((s, i) => {
    const y = 40 + i * 56;
    out.push(box(16, y, 150, 40, { title: s }));
    out.push(arrow(uid, `M167 ${y + 20}C190 ${y + 20} 184 140 203 140`));
  });
  out.push(box(206, 112, 136, 56, { title: "GatewayEvent", mono: true, sub: "one envelope" }));
  out.push(arrow(uid, "M343 140H369"));
  out.push(frame(372, 36, 188, 224, { title: "Policy engine" }), policyRows(372, 36));
  OUTCOMES.forEach((o, i) => {
    const y = 36 + i * 80;
    out.push(arrow(uid, `M561 ${y + 34}H587`));
    out.push(box(590, y, 154, 68, { title: o.title, sub: o.lines, kind: o.accent ? "accent" : "box" }));
  });
  out.push(arrow(uid, "M745 70H754V318H91V251", { loop: true }));
  out.push(label(420, 310, "reply to a channel message: ChannelService sends it and gets a delivery receipt", "dg-s", "middle"));
  return { w: 760, h: 336, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "gwn";
  const out: string[] = [defs(uid, 330, 700)];
  out.push(frame(4, 8, 316, 130, { title: "Event sources" }));
  SOURCES.forEach((s, i) => out.push(box(12 + (i % 2) * 152, 42 + Math.floor(i / 2) * 48, 148, 40, { title: s })));
  out.push(arrow(uid, "M165 139V157"));
  out.push(box(90, 160, 150, 52, { title: "GatewayEvent", mono: true, sub: "one envelope" }));
  out.push(arrow(uid, "M165 213V231"));
  out.push(frame(40, 234, 250, 224, { title: "Policy engine" }), policyRows(40, 234));
  OUTCOMES.forEach((o, i) => {
    const y = 478 + i * 58;
    out.push(box(40, y, 250, 48, { title: o.title, sub: o.line, kind: o.accent ? "accent" : "box" }));
    out.push(arrow(uid, i === 0 ? `M165 459V468H22V${y + 24}H37` : `M22 ${y - 34}V${y + 24}H37`));
  });
  out.push(arrow(uid, "M291 502H326V110H315", { loop: true }));
  out.push(label(8, 666, "Reply to a channel message: ChannelService"), label(8, 683, "sends it and gets a delivery receipt"));
  return { w: 330, h: 700, body: out.join("") };
}

export const gatewayFlow = {
  name: "gateway-flow",
  title: "Gateway message flow",
  desc:
    `${SOURCES.join(", ")} each become a GatewayEvent. The policy engine evaluates its policies in priority order and the first decision wins. ` +
    "Execute starts an agent run, queue defers it, and skip, merge or escalate do not run. A reply to a channel message is sent back by ChannelService.",
  caption:
    "Every input becomes one GatewayEvent and passes the policy engine before any model call. Only an execute decision starts an agent run.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "How an incoming event reaches the agent:",
    ordered: true,
    items: [
      `An event arrives from one of four sources: ${SOURCES.map((s) => s.toLowerCase()).join(", ")}.`,
      "It becomes a `GatewayEvent`: one envelope for every source.",
      {
        text: "The policy engine evaluates its policies in priority order, low first. The first decision wins; no decision means execute.",
        children: POLICIES.map(([p, name]) => `${p}: ${name}`),
      },
      {
        text: "The decision sets what happens:",
        children: OUTCOMES.map((o) => `${o.title}: ${o.line}.`),
      },
      "A reply to a channel message: `ChannelService` sends it and gets a delivery receipt.",
    ],
  } satisfies TextForm,
};
