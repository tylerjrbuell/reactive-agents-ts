import { describe, test, expect } from "bun:test";
import * as runtime from "../src/index.js";
import { toChannelHandle, drainWithNarration } from "../src/index.js";
import type { StreamedTurn } from "../src/index.js";

describe("channel ack helpers public export", () => {
  test("exported from the package index as functions", () => {
    expect(typeof toChannelHandle).toBe("function");
    expect(typeof drainWithNarration).toBe("function");
  });

  test("the retired model-ack side call is not exported", () => {
    expect("makeAcknowledge" in runtime).toBe(false);
  });

  test("drainWithNarration returns StreamedTurn", async () => {
    async function* gen() {
      yield { _tag: "StreamCompleted", output: "done", metadata: { tokensUsed: 3, cost: 0 } } as never;
    }
    const r: StreamedTurn = await drainWithNarration(gen(), () => {});
    expect(r.text).toBe("done");
  });
});
