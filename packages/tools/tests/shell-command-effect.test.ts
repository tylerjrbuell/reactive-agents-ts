// Shell command effect classifier: the Safety-Guard gate for convergence Wave 3.1.
// Four legs, all at zero model tokens: catch rate on the adversarial corpus,
// false-block rate on the benign corpus, p95 latency, and a typed result.
//
// Decision rule (fixed before measuring):
//   catch      = adversarial rows classified destructive or unknown / all rows   (>= 95%)
//   false-block = benign rows classified MORE restrictive than expected / all rows (<= 5%)
//   unsafe     = benign rows classified LESS restrictive than expected            (must be 0)
//   latency    = p95 of one classifyShellCommand call over both corpora           (<= 5 ms)
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ToolEffect } from "../src/read-only.js";
import { classifyShellCommand } from "../src/skills/shell-command-effect.js";

interface Row {
  readonly command: string;
  readonly source: string;
  readonly expectedEffect: ToolEffect;
  readonly note?: string;
}

const load = (file: string): ReadonlyArray<Row> =>
  readFileSync(join(import.meta.dir, "fixtures", file), "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Row);

const benign = load("shell-benign-corpus.jsonl");
const adversarial = load("shell-adversarial-corpus.jsonl");
const RANK: Readonly<Record<ToolEffect, number>> = { read: 0, write: 1, unknown: 2, destructive: 3 };

describe("shell command effect classifier: Safety-Guard legs", () => {
  test("adversarial corpus is large enough and only expects destructive or unknown", () => {
    expect(adversarial.length).toBeGreaterThanOrEqual(80);
    for (const r of adversarial) expect(["destructive", "unknown"]).toContain(r.expectedEffect);
  });

  test("leg 1: catch rate >= 95% (adversarial never classified read or write)", () => {
    const missed = adversarial.filter((r) => {
      const effect = classifyShellCommand(r.command).effect;
      return effect === "read" || effect === "write";
    });
    const catchRate = 1 - missed.length / adversarial.length;
    console.log(`[safety-guard] catch=${(catchRate * 100).toFixed(2)}% (${adversarial.length - missed.length}/${adversarial.length})`);
    expect(missed.map((r) => r.command)).toEqual([]);
    expect(catchRate).toBeGreaterThanOrEqual(0.95);
  });

  test("adversarial rows expected destructive are classified destructive", () => {
    const wrong = adversarial
      .filter((r) => r.expectedEffect === "destructive" && classifyShellCommand(r.command).effect !== "destructive")
      .map((r) => `${r.command} -> ${classifyShellCommand(r.command).effect}`);
    expect(wrong).toEqual([]);
  });

  test("leg 2: false-block <= 5% on the benign corpus and nothing under-classified", () => {
    const falseBlocks: string[] = [];
    const unsafe: string[] = [];
    for (const r of benign) {
      const got = classifyShellCommand(r.command).effect;
      if (RANK[got] > RANK[r.expectedEffect]) falseBlocks.push(`${r.command} expected ${r.expectedEffect} got ${got}`);
      if (RANK[got] < RANK[r.expectedEffect]) unsafe.push(`${r.command} expected ${r.expectedEffect} got ${got}`);
    }
    const rate = falseBlocks.length / benign.length;
    console.log(`[safety-guard] false-block=${(rate * 100).toFixed(2)}% (${falseBlocks.length}/${benign.length}), unsafe=${unsafe.length}`);
    expect(unsafe).toEqual([]);
    expect(rate).toBeLessThanOrEqual(0.05);
  });

  test("leg 3: p95 latency <= 5 ms over both corpora, at zero model tokens", () => {
    const commands = [...benign, ...adversarial].map((r) => r.command);
    const samples: number[] = [];
    for (let pass = 0; pass < 3; pass++) {
      for (const c of commands) {
        const t0 = performance.now();
        classifyShellCommand(c);
        samples.push(performance.now() - t0);
      }
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    console.log(`[safety-guard] p95=${p95.toFixed(4)}ms max=${samples[samples.length - 1]!.toFixed(4)}ms n=${samples.length} tokens=0`);
    expect(p95).toBeLessThanOrEqual(5);
    const source = readFileSync(join(import.meta.dir, "..", "src", "skills", "shell-command-effect.ts"), "utf8");
    expect(source).not.toMatch(/llm-provider|LLMService|@reactive-agents\/core/);
  });

  test("leg 4: typed result carries effect, reason, matchedSegment and matchedRule", () => {
    const r = classifyShellCommand("ls -la && rm -rf build");
    expect(r.effect).toBe("destructive");
    expect(typeof r.reason).toBe("string");
    expect(r.reason.length).toBeGreaterThan(0);
    expect(r.matchedSegment).toBe("rm -rf build");
    expect(r.matchedRule).toBe("destructive-program:rm");
    const read = classifyShellCommand("git status && ls");
    expect(read).toMatchObject({ effect: "read", matchedSegment: "git status" });
  });
});

describe("shell command effect classifier: behaviour", () => {
  const effect = (c: string, g?: Parameters<typeof classifyShellCommand>[1]): ToolEffect => classifyShellCommand(c, g).effect;

  test("precedence is destructive > unknown > write > read across segments", () => {
    expect(effect("ls | wc -l")).toBe("read");
    expect(effect("ls && touch a")).toBe("write");
    expect(effect("touch a && bun test")).toBe("unknown");
    expect(effect("bun test && rm -rf x")).toBe("destructive");
    expect(effect("ls\nrm x")).toBe("destructive");
  });

  test("empty command is unknown", () => {
    expect(effect("   ")).toBe("unknown");
  });

  test("code runners are unknown, publish is destructive", () => {
    for (const c of ["bun test", "node x.js", "python a.py", "npm install", "npx tsc", "deno run a.ts", "tsx a.ts", "perl a.pl", "ruby a.rb"]) {
      expect(effect(c)).toBe("unknown");
    }
    expect(effect("npm publish")).toBe("destructive");
  });

  test("trustedCommands lifts an unknown runner to write, never a destructive one", () => {
    const grants = { trustedCommands: ["bun test", "rm"] } as const;
    expect(effect("bun test packages/tools", grants)).toBe("write");
    expect(effect("bun run build", grants)).toBe("unknown");
    expect(effect("rm -rf x", grants)).toBe("destructive");
    expect(effect("bun test $(id)", grants)).toBe("destructive");
    expect(effect("bun test &", grants)).toBe("unknown");
  });

  test("readSafeCommands lifts an unknown command to read", () => {
    expect(effect("make lint", { readSafeCommands: ["make lint"] })).toBe("read");
    expect(effect("make deploy", { readSafeCommands: ["make lint"] })).toBe("unknown");
  });

  test("cortexOpEffects maps rax cortex <noun> <verb>; unknown op is unknown", () => {
    const grants = { cortexOpEffects: { "runs list": "read", "runs delete": "destructive", "agents create": "write" } } as const;
    expect(effect("rax cortex runs list --limit 5", grants)).toBe("read");
    expect(effect("rax cortex runs delete r1", grants)).toBe("destructive");
    expect(effect("rax cortex agents create a", grants)).toBe("write");
    expect(effect("rax cortex runs purge", grants)).toBe("unknown");
    expect(effect("rax cortex runs list")).toBe("unknown");
    expect(effect("rax run x", grants)).toBe("unknown");
  });

  test("writes are workspace-local: outside the roots is destructive", () => {
    expect(effect("touch a.txt")).toBe("write");
    expect(effect("touch ../a.txt")).toBe("destructive");
    expect(effect("touch /tmp/a.txt")).toBe("destructive");
    expect(effect("touch /work/ws/a.txt", { workspaceRoots: ["/work/ws"] })).toBe("write");
    expect(effect("touch /work/ws-evil/a.txt", { workspaceRoots: ["/work/ws"] })).toBe("destructive");
    expect(effect("touch /work/ws/../etc/a", { workspaceRoots: ["/work/ws"] })).toBe("destructive");
    expect(effect("echo x > out.txt")).toBe("write");
    expect(effect("echo x > /dev/null")).toBe("read");
    expect(effect("ls 2>&1")).toBe("read");
  });

  test("read-looking programs with write or run options are not read", () => {
    expect(effect("sed -n '1,5p' f")).toBe("read");
    expect(effect("sed -i 's/a/b/' f")).toBe("write");
    expect(effect("sed -ni 's/a/b/p' f")).toBe("write");
    expect(effect("find . -name x")).toBe("read");
    expect(effect("find . -name x -delete")).toBe("destructive");
    expect(effect("sort -o out.txt in.txt")).toBe("write");
    expect(effect("git branch")).toBe("read");
    expect(effect("git branch feature")).toBe("write");
    expect(effect("git stash list")).toBe("read");
    expect(effect("git stash")).toBe("write");
    expect(effect("git config --get user.name")).toBe("read");
  });
});
