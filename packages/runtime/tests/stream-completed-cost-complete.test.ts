import { describe, it, expect } from "bun:test";
import { ReactiveAgents } from "../src/builder.js";
import type { AgentStreamEvent, StreamDensity } from "../src/stream-types.js";

// GitHub #526: StreamCompleted.metadata.costComplete is always a boolean, even
// on local/test-provider runs where run() omits it (absent = complete).
describe("StreamCompleted.metadata.costComplete", () => {
  for (const density of ["tokens", "full"] as const satisfies ReadonlyArray<StreamDensity>) {
    it(`is an explicit boolean at density ${density}`, async () => {
      const agent = await ReactiveAgents.create()
        .withTestScenario([{ text: "FINAL ANSWER: done" }])
        .build();

      const events: AgentStreamEvent[] = [];
      for await (const event of agent.runStream("hi", { density })) events.push(event);

      const last = events[events.length - 1];
      expect(last?._tag).toBe("StreamCompleted");
      if (last?._tag === "StreamCompleted") {
        expect(typeof last.metadata.costComplete).toBe("boolean");
        expect(last.metadata.costComplete).toBe(true);
      }
      await agent.dispose();
    });
  }
});
