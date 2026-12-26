import { describe, expect, it } from "bun:test";
import {
  ACTIVATED_SKILLS_CARRY_LIMIT,
  ActivatedSkillsCarry,
  fitActivatedSkillBlocks,
  mergeTurnSkills,
  activatedSkillNamesOfResult,
} from "../src/chat/activated-skills-carry.js";
import { TodoCarry } from "../src/chat/todo-seed.js";
import { ChatEngine } from "../src/chat/engine.js";
import type { AgentStreamEvent } from "../src/stream-types.js";

describe("ActivatedSkillsCarry — session skill carry with LRU and body budget caps", () => {
  it("dedupes case-insensitively and enforces LRU cap (newest 5 kept)", () => {
    const carry = new ActivatedSkillsCarry(["s1", "s2", "s3", "s4", "s5"]);
    expect(carry.names).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    carry.add("s6");
    expect(carry.names).toEqual(["s2", "s3", "s4", "s5", "s6"]);
    expect(carry.names.length).toBe(ACTIVATED_SKILLS_CARRY_LIMIT);
    // Re-adding s2 bumps it to newest
    carry.add("S2");
    expect(carry.names).toEqual(["s3", "s4", "s5", "s6", "S2"]);
    carry.clear();
    expect(carry.names).toEqual([]);
  });

  it("mergeTurnSkills merges carried + per-turn pins without duplicates and returns {} when empty", () => {
    expect(mergeTurnSkills([])).toEqual({});
    expect(mergeTurnSkills(["a", "b"], { activate: ["b", "c"] })).toEqual({
      skills: { activate: ["a", "b", "c"] },
    });
  });

  it("fitActivatedSkillBlocks enforces maxChars budget, keeping newest skills first", () => {
    const skills = [
      { name: "old", body: "x".repeat(500) },
      { name: "mid", body: "y".repeat(500) },
      { name: "new", body: "z".repeat(500) },
    ];
    const { kept, xml } = fitActivatedSkillBlocks(skills, (s) => `<skill name="${s.name}">${s.body}</skill>`, 1100);
    expect(kept.map((s) => s.name)).toEqual(["mid", "new"]);
    expect(xml).toContain('name="new"');
    expect(xml).toContain('name="mid"');
    expect(xml).not.toContain('name="old"');
  });

  it("TodoCarry observes skill-activated LedgerEntry events and buffered runLedger results", () => {
    const todo = new TodoCarry();
    const ev: AgentStreamEvent = {
      _tag: "LedgerEntry",
      seq: 1,
      entry: { kind: "skill-activated", name: "effect-ts", sha256: "abc", source: "installed", via: "agent", tokens: 120, iteration: 1 },
    };
    todo.observe(ev);
    expect(todo.activatedSkills.names).toEqual(["effect-ts"]);

    const extracted = activatedSkillNamesOfResult({
      metadata: {
        runLedger: [{ kind: "skill-activated", name: "release-notes" }],
      },
    });
    expect(extracted).toEqual(["release-notes"]);
  });

  it("ChatEngine carries a skill activated on turn 1 into turn 2 automatically", async () => {
    const seenSkills: Array<readonly string[] | undefined> = [];
    const engine = new ChatEngine(
      {
        runStreamTask: (_input, opts) => {
          seenSkills.push(opts?.skills?.activate);
          async function* gen(): AsyncGenerator<AgentStreamEvent> {
            if (seenSkills.length === 1) {
              yield {
                _tag: "LedgerEntry",
                seq: 1,
                entry: { kind: "skill-activated", name: "deploy-skill", sha256: "h1", source: "installed", via: "agent", tokens: 100, iteration: 1 },
              };
            }
            yield {
              _tag: "StreamCompleted",
              output: "ok",
              metadata: { stepsCount: 1, tokensUsed: 10, duration: 5, cost: 0 },
            };
          }
          return Object.assign(gen(), {
            pause: async () => {},
            resume: async () => {},
            stop: async () => {},
            terminate: async () => {},
            status: () => "completed" as const,
            inspect: () => undefined,
            controlEvents: () => [],
            steer: () => ({ accepted: false as const, reason: "no-live-run" as const }),
            children: () => [],
            child: () => undefined,
          });
        },
        complete: async () => ({ message: "hi", tokens: 1 }),
      },
      { sessionId: "sess_test_skills" },
    );

    for await (const _ of engine.streamTurn("Turn 1")) void _;
    expect(engine.carry.activatedSkills.names).toEqual(["deploy-skill"]);
    expect(seenSkills[0]).toBeUndefined();

    for await (const _ of engine.streamTurn("Turn 2")) void _;
    expect(seenSkills[1]).toEqual(["deploy-skill"]);
  });
});
