/**
 * How `agent.runStream()` works: the run executes in a fiber owned by the
 * stream and its events reach the caller through one queue.
 *
 * Sources (read 2026-12-17), all in packages/runtime/src/engine/execute-stream.ts:
 *   - `Queue.unbounded<AgentStreamEvent>()` holds the events;
 *   - the run-scope stream sink offers `TextDelta` events to the queue, and
 *     event-bus subscriptions offer tool, iteration and phase events
 *     (`ToolCallStarted`, `IterationProgress`, `PhaseStarted`, ...);
 *   - the producer is forked with `Effect.forkScoped` inside
 *     `EStream.unwrapScoped`, so closing the stream interrupts the run;
 *   - `EStream.unfoldEffect` takes from the queue and stops after
 *     `StreamCompleted`, `StreamError` or `StreamCancelled`;
 *   - `runStream()` hands the caller an `AsyncGenerator` over that stream
 *     (packages/runtime/src/agent/stream-pump.ts).
 * The text diagram this replaces named `Stream.unfold`; the code uses
 * `unfoldEffect`.
 */
import { arrow, box, defs, frame, type SvgArt } from "./svg";
import type { TextForm } from "./text";

export const TERMINAL_EVENTS: readonly string[] = ["StreamCompleted", "StreamError", "StreamCancelled"];

function wide(): SvgArt {
  const uid = "stw";
  const out: string[] = [defs(uid, 760, 372)];
  // The call enters the engine at execute(task) (centre y 99), not at the
  // frame's lower corner.
  out.push(box(12, 71, 124, 56, { title: "runStream()", mono: true, sub: "your call" }));
  out.push(arrow(uid, "M137 99H183"));
  out.push(frame(166, 24, 360, 222, { title: "ExecutionEngine" }));
  out.push(box(186, 70, 150, 58, { title: "execute(task)", mono: true, sub: "Effect.forkScoped" }));
  out.push(arrow(uid, "M261 129V157"));
  out.push(box(186, 160, 160, 70, { title: "Events", sub: ["TextDelta: stream sink", "tool, iteration, phase"] }));
  out.push(arrow(uid, "M347 195H356V145H363"));
  out.push(box(366, 100, 150, 90, { title: "Queue.unbounded", mono: true, sub: ["events wait here,", "in order"], kind: "accent" }));
  out.push(arrow(uid, "M441 191V271"));
  out.push(box(320, 274, 210, 84, { title: "Event stream", sub: ["Stream.unfoldEffect; ends at", "StreamCompleted, StreamError", "or StreamCancelled"] }));
  out.push(arrow(uid, "M531 316H567"));
  out.push(box(570, 286, 176, 60, { title: "AsyncGenerator", mono: true, sub: "what you iterate" }));
  return { w: 760, h: 372, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "stn";
  const out: string[] = [defs(uid, 330, 556)];
  out.push(box(40, 8, 250, 48, { title: "runStream()", mono: true, sub: "your call" }));
  out.push(arrow(uid, "M165 57V75"));
  out.push(frame(4, 78, 322, 278, { title: "ExecutionEngine" }));
  out.push(box(20, 112, 290, 56, { title: "execute(task)", mono: true, sub: "Effect.forkScoped" }));
  out.push(arrow(uid, "M165 169V187"));
  out.push(box(20, 190, 290, 60, { title: "Events", sub: ["TextDelta: stream sink", "tool, iteration, phase"] }));
  out.push(arrow(uid, "M165 251V269"));
  out.push(box(20, 272, 290, 70, { title: "Queue.unbounded", mono: true, sub: ["events wait here, in order"], kind: "accent" }));
  out.push(arrow(uid, "M165 357V378"));
  out.push(box(20, 380, 290, 84, { title: "Event stream", sub: ["Stream.unfoldEffect; ends at", "StreamCompleted, StreamError", "or StreamCancelled"] }));
  out.push(arrow(uid, "M165 465V483"));
  out.push(box(40, 486, 250, 56, { title: "AsyncGenerator", mono: true, sub: "what you iterate" }));
  return { w: 330, h: 556, body: out.join("") };
}

export const streaming = {
  name: "streaming",
  title: "How runStream works",
  desc:
    "runStream() starts execute(task) in a fiber owned by the stream inside the ExecutionEngine. The run's events, text deltas from the stream sink and tool, iteration and phase events, " +
    `go into one unbounded queue. An event stream reads the queue and ends at ${TERMINAL_EVENTS.join(", ")}. The caller iterates it as an AsyncGenerator.`,
  caption: "The run and the caller are decoupled by one queue: the run writes events as they happen, the stream reads them in order.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "What happens when you call `agent.runStream(task)`:",
    ordered: true,
    items: [
      "The `ExecutionEngine` starts `execute(task)` in a fiber owned by the stream (`Effect.forkScoped`) when you start reading. The run does not wait for the reader, and closing the stream stops the run.",
      "As the run goes, events are offered to one `Queue.unbounded`: `TextDelta` from the run's stream sink, and tool, iteration and phase events from the event bus.",
      "An event stream (`Stream.unfoldEffect`) takes events from the queue in order. It ends after a terminal event.",
      {
        text: "The terminal events are:",
        children: TERMINAL_EVENTS.map((e) => `\`${e}\``),
      },
      "`runStream()` gives you that stream as an `AsyncGenerator`, which you iterate with `for await`.",
    ],
  } satisfies TextForm,
};
