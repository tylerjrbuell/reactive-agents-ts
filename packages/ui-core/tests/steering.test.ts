import { describe, expect, test } from "bun:test";
import { createSteer, parseSteeringReceipt, parseUiStreamEvent, type FetchLike, type SteeringReceipt } from "../src/index.js";

const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

describe("steer events", () => {
  test("SteeringApplied and unconsumedSteering parse as stream events", () => {
    const applied = parseUiStreamEvent(JSON.stringify({ _tag: "SteeringApplied", id: "s1", iteration: 3 }));
    expect(applied).toEqual({ _tag: "SteeringApplied", id: "s1", iteration: 3 });
    const done = parseUiStreamEvent(
      JSON.stringify({ _tag: "StreamCancelled", reason: "x", iterationsCompleted: 1, unconsumedSteering: [{ id: "s2", text: "hi", queuedAt: 5 }] }),
    );
    expect(done?._tag === "StreamCancelled" && done.unconsumedSteering?.[0]?.id).toBe("s2");
  });
});

describe("createSteer", () => {
  test("the adapter's receipt comes back, accepted and rejected", async () => {
    const accepted: SteeringReceipt = { accepted: true, id: "m1" };
    expect(await createSteer({ steer: () => accepted })("go left")).toEqual(accepted);
    const refused: SteeringReceipt = { accepted: false, reason: "queue-full" };
    expect(await createSteer({ steer: async () => refused })("go left")).toEqual(refused);
  });

  test("steerUrl posts text and the run id and reads the receipt", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return json({ accepted: true, id: "m2" });
    };
    const steer = createSteer({ steerUrl: "/api/steer", fetchImpl }, () => "run-9");
    expect(await steer("shorter")).toEqual({ accepted: true, id: "m2" });
    expect(calls).toEqual([{ url: "/api/steer", body: { text: "shorter", runId: "run-9" } }]);
  });

  test("a rejection over the wire keeps its reason; a JSON reply that is no receipt is no-live-run", async () => {
    const reply = (body: unknown): FetchLike => async () => json(body);
    expect(await createSteer({ steerUrl: "/s", fetchImpl: reply({ accepted: false, reason: "too-long" }) })("x")).toEqual({ accepted: false, reason: "too-long" });
    expect(await createSteer({ steerUrl: "/s", fetchImpl: reply({ nope: 1 }) })("x")).toEqual({ accepted: false, reason: "no-live-run" });
    // A 409 no-live-run answer is the server saying so: it stays no-live-run.
    const clash: FetchLike = async () => new Response(JSON.stringify({ accepted: false, reason: "no-live-run" }), { status: 409 });
    expect(await createSteer({ steerUrl: "/s", fetchImpl: clash })("x")).toEqual({ accepted: false, reason: "no-live-run" });
  });

  test("a network error, a 5xx and a reply that is not JSON are unreachable, not no-live-run", async () => {
    const down: FetchLike = async () => {
      throw new Error("offline");
    };
    expect(await createSteer({ steerUrl: "/s", fetchImpl: down })("x")).toEqual({ accepted: false, reason: "unreachable" });
    const broken: FetchLike = async () => new Response(JSON.stringify({ accepted: false, reason: "no-live-run" }), { status: 503 });
    expect(await createSteer({ steerUrl: "/s", fetchImpl: broken })("x")).toEqual({ accepted: false, reason: "unreachable" });
    const html: FetchLike = async () => new Response("<html>bad gateway</html>", { status: 200 });
    expect(await createSteer({ steerUrl: "/s", fetchImpl: html })("x")).toEqual({ accepted: false, reason: "unreachable" });
  });

  test("with neither adapter nor url the run is not live", async () => {
    expect(await createSteer({})("x")).toEqual({ accepted: false, reason: "no-live-run" });
  });

  test("parseSteeringReceipt rejects an unknown reason, and never reads `unreachable` off the wire", () => {
    expect(parseSteeringReceipt({ accepted: false, reason: "weird" })).toEqual({ accepted: false, reason: "no-live-run" });
    expect(parseSteeringReceipt({ accepted: false, reason: "unreachable" })).toEqual({ accepted: false, reason: "no-live-run" });
  });
});
