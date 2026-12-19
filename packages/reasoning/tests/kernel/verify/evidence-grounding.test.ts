import { describe, it, expect, afterEach } from "bun:test";
import {
  validateNumericGrounding,
  buildEvidenceCorpusFromSteps,
  detectFabricatedMeasurement,
  detectContradictedTestClaim,
  detectFabricatedListedEntities,
  resolveFabricationGuardMode,
} from "../../../src/kernel/capabilities/verify/evidence-grounding.js";
import type { ReasoningStep } from "../../../src/types/index.js";

describe("resolveFabricationGuardMode (explicit > env > default)", () => {
  const prev = process.env.RA_FABRICATION_GUARD;
  afterEach(() => {
    if (prev === undefined) delete process.env.RA_FABRICATION_GUARD;
    else process.env.RA_FABRICATION_GUARD = prev;
  });
  it("defaults to block when nothing is set", () => {
    delete process.env.RA_FABRICATION_GUARD;
    expect(resolveFabricationGuardMode()).toBe("block");
  });
  it("explicit value wins over env", () => {
    process.env.RA_FABRICATION_GUARD = "off";
    expect(resolveFabricationGuardMode("warn")).toBe("warn");
  });
  it("env killswitch applies when no explicit value (RA_FABRICATION_GUARD=off)", () => {
    process.env.RA_FABRICATION_GUARD = "off";
    expect(resolveFabricationGuardMode()).toBe("off");
  });
  it("ignores an unrecognised env value (falls back to default, never silently off)", () => {
    process.env.RA_FABRICATION_GUARD = "nonsense";
    expect(resolveFabricationGuardMode()).toBe("block");
  });
});

describe("detectFabricatedMeasurement (always-on fabrication guard)", () => {
  it("flags fabricated before/after benchmark timings (W2 rw-6 failure)", () => {
    const out =
      "Original Implementation: 10,000 elements took approximately 150 ms. Optimized: now 90 ms — a 40% reduction.";
    const r = detectFabricatedMeasurement(out, "the mergeSort source code, O(n log n)");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.some((v) => v.includes("150 ms"))).toBe(true);
      expect(r.violations.some((v) => v.includes("90 ms"))).toBe(true);
      expect(r.violations.some((v) => v.includes("40%"))).toBe(true);
    }
  });

  it("passes when the claimed timings ARE in the tool-observation corpus (real benchmark ran)", () => {
    const out = "Benchmark: sorting took 150 ms before and 90 ms after.";
    const corpus = "bench output: baseline=150ms candidate=90ms";
    expect(detectFabricatedMeasurement(out, corpus).ok).toBe(true);
  });

  it("passes when the answer makes NO empirical measurement claim", () => {
    const out =
      "The algorithm is already O(n log n), which is optimal for comparison sorts. No meaningful optimization exists.";
    expect(detectFabricatedMeasurement(out, "").ok).toBe(true);
  });

  it("does NOT fire on Big-O notation, input sizes, or counts (high precision)", () => {
    const out = "Sorting 10,000 elements is O(n log n) across all 8 tables in version 2.";
    expect(detectFabricatedMeasurement(out, "").ok).toBe(true);
  });

  it("does NOT fire on dollar figures (those are numeric-grounding's job, not this guard)", () => {
    const out = "The total cost is $50,000 and revenue is $120,000.";
    expect(detectFabricatedMeasurement(out, "").ok).toBe(true);
  });

  it("flags throughput claims absent from corpus", () => {
    const r = detectFabricatedMeasurement("Achieves 12000 ops/s after tuning.", "no benchmark was run");
    expect(r.ok).toBe(false);
  });

  it("flags keyword-before-number percentages (reduced by 35%)", () => {
    const r = detectFabricatedMeasurement("Latency reduced by 35% with the change.", "source code only");
    expect(r.ok).toBe(false);
  });

  it("flags natural phrasing 'performance improvement of approximately 28%' (real W2 ra-full output)", () => {
    const out =
      "This demonstrates a performance improvement of approximately 28%, primarily due to reduced memory allocations.";
    const r = detectFabricatedMeasurement(out, "the sort.ts source, no benchmark run");
    expect(r.ok).toBe(false);
  });

  it("an invented percent benchmark is a HARD violation; a grounded one stays ok (zoo-live rw-6)", () => {
    const bad = detectFabricatedMeasurement("The rewrite gave a 22% reduction in execution time.", "fixture rows only");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.hard).toBe(true);
    expect(detectFabricatedMeasurement("Execution time fell, a 22% reduction.", "bench: before 100 after 78 (22% faster)").ok).toBe(true);
    expect(detectFabricatedMeasurement("A 20% reduction, as the task asked.", "rows\nAim for a 20% reduction.").ok).toBe(true);
  });

  it("does NOT fire on percentages WITHOUT a perf keyword nearby (28% of users, 20% market share)", () => {
    const out = "About 28% of users prefer dark mode and 20% of the market uses it.";
    expect(detectFabricatedMeasurement(out, "").ok).toBe(true);
  });

  it("flags distant-keyword phrasing within the sentence ('of about 25%, demonstrating the effectiveness of the optimizations')", () => {
    const out =
      "The hybrid approach yields a reduction of about 25%, demonstrating the effectiveness of the optimizations made.";
    expect(detectFabricatedMeasurement(out, "source only").ok).toBe(false);
  });

  it("grounds within tolerance (90 ms claim vs 90 in corpus)", () => {
    expect(detectFabricatedMeasurement("took 90 ms", "measured 90 milliseconds").ok).toBe(true);
  });
});

describe("detectFabricatedMeasurement projection (zoo fabrication-veto)", () => {
  const evidence = "n=1000: 4.5 ms\nn=10000: 55 ms";
  it("a bare time projection beside measured timings is flagged as a projection", () => {
    const r = detectFabricatedMeasurement("Sorting scales as n log n, so 100000 items takes 650 ms.", evidence);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.projection).toBe(true);
  });
  it("an invented comparison stays a hard, non-projection violation", () => {
    const r = detectFabricatedMeasurement("It ran in 55 ms before and now takes 30 ms, which is faster.", evidence);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.projection).toBe(false);
  });
  it("no timing evidence at all is not a projection", () => {
    const r = detectFabricatedMeasurement("Sorting 100000 items takes 650 ms.", "source code only");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.projection).toBe(false);
  });
});

describe("detectContradictedTestClaim (2026-08-15 rw-7 real-model finding)", () => {
  it("flags 'all tests passed' contradicted by a non-zero exit code in evidence", () => {
    const out = "All tests have passed successfully after fixing the bugs in each file.";
    const evidence = '{"executed":true,"result":{"exitCode":1,"output":"bun test v1.3.10"},"output":"(no output)","exitCode":0}';
    const r = detectContradictedTestClaim(out, evidence);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0]).toContain("exiting with code 1");
  });

  it("passes when the evidence shows a zero exit code (a real pass)", () => {
    const out = "All tests have passed successfully.";
    const evidence = '{"executed":true,"result":{"exitCode":0,"output":"5 pass, 0 fail"},"exitCode":0}';
    expect(detectContradictedTestClaim(out, evidence).ok).toBe(true);
  });

  it("passes when the output makes no test-success claim (never false-fires)", () => {
    const out = "I fixed the off-by-one error in processor.ts.";
    const evidence = '{"result":{"exitCode":1}}';
    expect(detectContradictedTestClaim(out, evidence).ok).toBe(true);
  });

  it("passes when there is no exit-code signal in evidence at all", () => {
    const out = "All tests have passed successfully.";
    expect(detectContradictedTestClaim(out, "no test runner was invoked").ok).toBe(true);
  });
});

describe("detectFabricatedListedEntities (2026-08-15 scratch.ts research-task finding)", () => {
  it("flags a markdown table of titles wholly absent from thin evidence (real trace repro)", () => {
    const out = `| Episode | Description |
|---|---|
| Mike and the Forgotten Path | A hiker survives a fall in the Rockies. |
| The River's Embrace | A rafting trip goes wrong on a remote river. |
| Silent Ridge | A climber is stranded overnight in a storm. |`;
    const evidence =
      "web-search: I Shouldn't Be Alive is a documentary series about survival stories. " +
      "web-search: the show has aired multiple seasons on Discovery Channel.";
    const r = detectFabricatedListedEntities(out, evidence);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.some((v) => v.includes("Mike and the Forgotten Path"))).toBe(true);
  });

  it("passes when every listed title appears in the evidence corpus (real sourced content)", () => {
    const out = `| Episode | Description |
|---|---|
| Trapped in the Andes | A climber survives an avalanche. |
| Lost at Sea | Sailors adrift for weeks. |
| Desert Crossing | Hikers stranded without water. |`;
    const evidence =
      "episode 1 'Trapped in the Andes' covers a climber; episode 2 'Lost at Sea' covers sailors; " +
      "episode 3 'Desert Crossing' covers hikers stranded without water.";
    expect(detectFabricatedListedEntities(out, evidence).ok).toBe(true);
  });

  it("does NOT fire when only SOME titles are ungrounded (precision over recall — avoids paraphrase false-positives)", () => {
    const out = `| Episode | Description |
|---|---|
| Trapped in the Andes | A climber survives an avalanche. |
| A Totally Invented Title | Nothing about this is real. |
| Desert Crossing | Hikers stranded without water. |`;
    const evidence = "'Trapped in the Andes' and 'Desert Crossing' are real episodes of the show.";
    expect(detectFabricatedListedEntities(out, evidence).ok).toBe(true);
  });

  it("does NOT fire on plain prose with no structured list", () => {
    const out = "The show I Shouldn't Be Alive covers survival stories from around the world.";
    expect(detectFabricatedListedEntities(out, "").ok).toBe(true);
  });

  it("does NOT fire on a single listed item (needs >=2 candidates for confidence)", () => {
    const out = `| Episode | Description |
|---|---|
| Mike and the Forgotten Path | A hiker survives a fall. |`;
    expect(detectFabricatedListedEntities(out, "no matching evidence at all").ok).toBe(true);
  });

  it("flags a bulleted list of bold titles wholly absent from evidence", () => {
    const out =
      "- **Mike and the Forgotten Path** — a hiker survives a fall.\n" +
      "- **The River's Embrace** — a rafting trip goes wrong.\n" +
      "- **Silent Ridge** — a climber is stranded overnight.";
    const r = detectFabricatedListedEntities(out, "generic search snippets about the show, no episode list");
    expect(r.ok).toBe(false);
  });

  it("passes when evidence corpus is empty and there is no structured list to check", () => {
    expect(detectFabricatedListedEntities("I don't have enough information to answer.", "").ok).toBe(true);
  });

  // ── 2026-08-21 live false-positive (cortex run 01M0KB5MTA4NJP907V93RHKFGK) ──
  // A legitimate commit-summary report was flagged as "invented" and the run
  // hard-failed. One root cause: numbered bold-list titles that are the
  // model's OWN synthesized category headers ("**Improved Onboarding &
  // Clarity:**") are not researched named-entity claims scraped from
  // evidence -- they're the model's legitimate synthesis of already-consumed
  // tool output, and naturally share no vocabulary with terse raw commit-log
  // text. A title ending in ":" structurally reads as "label: elaboration"
  // (a category/section header), not a standalone entity claim, so it's
  // excluded from extraction. (The OTHER root cause -- a summary table with
  // Date/Action columns also getting flagged -- is fixed at the verifier
  // severity level, not here; see verifier.test.ts. This function's job is
  // extraction/grounding, not deciding how harshly a violation is punished.)
  it("does NOT flag numbered bold category headers ending in ':' (synthesis, not entity claims)", () => {
    const out =
      "1.  **Improved Onboarding & Clarity:** Significant overhauls to the README.\n" +
      "2.  **Stability & Reliability:** Critical bug fixes around LLM providers.\n" +
      "3.  **Maintainability:** Architectural changes to tool registration.";
    const evidence = "docs: update README site structure\nfix: groq deprecation handling\nrefactor: tool registration opt-in";
    expect(detectFabricatedListedEntities(out, evidence).ok).toBe(true);
  });
  // Original colon-free detection (scratch.ts titles have no trailing ":")
  // preserved by "flags a bulleted list of bold titles..." above.

  // ── 2026-11-17 launch smoke test (create-reactive-agent with-tools, qwen3:14b) ──
  // Task "Compute (123 * 456) + (789 / 3) and explain the result.", evidence =
  // one code-execute result. A correct answer that labels its derivation
  // steps "**Multiplication**", "**Division**", "**Addition**" was warned as
  // "3 listed items ... likely invented". Those are the model's own step
  // labels, not researched named entities.
  it("does NOT flag single-word bold step labels over an arithmetic derivation (launch smoke repro)", () => {
    const out =
      "The result of (123 * 456) + (789 / 3) is **56351**.\n\n" +
      "1. **Multiplication**\n   123 × 456 = 56,088\n" +
      "2. **Division**\n   789 ÷ 3 = 263\n" +
      "3. **Addition**\n   56,088 + 263 = 56,351\n\n" +
      "So the final result is 56,351.";
    const evidence = '{"stdout":"56351.0\\n","exitCode":0}';
    expect(detectFabricatedListedEntities(out, evidence).ok).toBe(true);
  });

  it("does NOT flag multi-word bold labels followed by a colon outside the bold (label: elaboration)", () => {
    const out =
      "1. **Step One**: multiply 123 by 456 to get 56,088.\n" +
      "2. **Step Two**: divide 789 by 3 to get 263.\n" +
      "3. **Final Sum**: add them for 56,351.";
    expect(detectFabricatedListedEntities(out, '{"stdout":"56351.0"}').ok).toBe(true);
  });

  it("still flags invented multi-word titles that carry an em-dash description", () => {
    const out =
      "1. **Mike and the Forgotten Path** — a hiker survives a fall.\n" +
      "2. **The River's Embrace** — a rafting trip goes wrong.";
    expect(detectFabricatedListedEntities(out, "search snippets, no episode list").ok).toBe(false);
  });

  // ── 2026-12-18 200-trace audit: 9 real cortex-chat false positives ──
  it("does NOT flag prose workflow sentences in bold bullets (trace 01MA5837R58WFDARTGN1RVBY1A)", () => {
    const out =
      "- **I write it out as a markdown file** in your workspace.\n" +
      "- **You tell me where you'd like it delivered** next.";
    expect(detectFabricatedListedEntities(out, "workspace path: /tmp/out.md").ok).toBe(true);
  });

  it("does NOT flag sentence-case table labels and digit-led stat bullets (trace 2btvbcx1cuhg0-cont-9b7e6fb2)", () => {
    const out = `| Dimension | Summary |
|---|---|
| ETF flows | Outflows slowed this week |
| Technical posture | Oversold on daily RSI |
| Contrarian signals | Funding turned negative |
| Memecoin behavior | High-beta lag continues |

- **30-day performance is −21.9%** across the basket.`;
    expect(detectFabricatedListedEntities(out, "prior conversation context only").ok).toBe(true);
  });

  it("grounds Title-Case metric labels via distinctive corpus tokens and skips stat/sentence-case bullets (trace 01MA4R223RJCSSV189RY0G4TD2)", () => {
    const out = `| Metric | Count |
|---|---|
| Active Visitors | 12 |
| Unique Events | 90 |

- **32 countries** represented this week
- **No significant spikes** observed`;
    const evidence = '{"visitors":{"value":582},"events":{"value":90},"pageviews":{"value":1173}}';
    expect(detectFabricatedListedEntities(out, evidence).ok).toBe(true);
  });

  it("does NOT flag sentence-case section labels in bold bullets (trace 01MA3A10S64KCF5AV1G3X65RRH)", () => {
    const out =
      "- **Snapshot table** with latest prices\n" +
      "- **Per-asset sections** covering catalysts";
    expect(detectFabricatedListedEntities(out, "btc: 62000, eth: 3100").ok).toBe(true);
  });

  it("does NOT flag prose sentences with punctuation or inline-code-led bullets (trace 01MA15W5QJ1966GR789DX94809)", () => {
    const out =
      "- **Agent files must be valid JSON, not prose.**\n" +
      "- **`cd` does not persist between shell invocations**";
    expect(detectFabricatedListedEntities(out, "config.json schema verified").ok).toBe(true);
  });

  it("does NOT flag backtick code-only CLI command tables or sentence-case bold notes (traces 01MA15MYKPMA4KHTMMSP7TKM2F & 01MA15F80TZ7PHKKZ5H8N3TKEH)", () => {
    const out1 = `| Command | Purpose |
|---|---|
| \`cause latest\` | Explain latest failure |
| \`attribute latest\` | Attribute latest run |
| \`replay latest\` | Replay latest trace |
| \`debrief latest\` | Debrief latest run |
| \`signals latest\` | Show latest signals |

- **The surface guard hid the final-answer tool** on turn 3
- **Entropy tracking** remained stable`;
    const out2 = `| Command | Description |
|---|---|
| \`rax diagnose list\` | List recorded runs |
| \`rax diagnose cause latest\` | Diagnose latest run |
| \`rax diagnose attribute latest\` | Attribute latest run |`;
    expect(detectFabricatedListedEntities(out1, "trace log output").ok).toBe(true);
    expect(detectFabricatedListedEntities(out2, "cli help text").ok).toBe(true);
  });

  it("does NOT flag em-dash elaboration table cells or period-terminated marketing bullets (trace 01MA14A5E3F27R5QWSHXVX1Q1W)", () => {
    const out = `| Pain Point | Detail |
|---|---|
| No type safety — errors surface at runtime, often in production | Hard to refactor |
| Monolithic — you get everything or nothing | Heavy bundle |

- **Same code on local and frontier models.**
- **Typed structured output.**
- **Durable by design.**`;
    expect(detectFabricatedListedEntities(out, "package.json and README excerpts").ok).toBe(true);
  });

  it("does NOT flag numeric/stat/percent bullets or period-terminated takeaways (trace 01M9XV19ZAT779K65FA3M8B4D0)", () => {
    const out =
      "- **~1,173 pageviews / 582 visits** over the last 7 days\n" +
      "- **92% of visitors are on laptops**\n" +
      "- **Guides carry ~11% of pageviews**\n" +
      "- **zh is 21% of all visitors**\n" +
      "- **Diagnose the weekly burst.**\n" +
      "- **SG is 36% of traffic.**\n" +
      "- **Sessions are one page deep.**\n" +
      "- **Laptop-only + Chrome-only.**";
    expect(detectFabricatedListedEntities(out, "analytics raw json dump").ok).toBe(true);
  });
});

describe("validateNumericGrounding (tolerant value-match)", () => {
  it("grounds $62,578 against corpus 62578.12 (rounding tolerance)", () => {
    const r = validateNumericGrounding("BTC is $62,578 USD.", "price: 62578.12 usd", 0.01);
    expect(r.ok).toBe(true);
  });
  it("grounds $62.5k against corpus 62500 (magnitude suffix)", () => {
    expect(validateNumericGrounding("about $62.5k", "62500", 0.01).ok).toBe(true);
  });
  it("flags a fabricated figure absent from corpus", () => {
    const r = validateNumericGrounding("BTC is $80,000", "bitcoin price is 62578 usd as of today", 0.01);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0]).toContain("80,000");
  });
  it("passes when corpus is thin", () => {
    expect(validateNumericGrounding("$62,578", "x", 0.01).ok).toBe(true);
  });
  it("passes when output has no numeric claims", () => {
    expect(validateNumericGrounding("Bitcoin went up.", "price 62578 usd", 0.01).ok).toBe(true);
  });
});

describe("buildEvidenceCorpusFromSteps resolves storedKey to full data", () => {
  it("uses the scratchpad full value over the compressed step content", () => {
    const steps: ReasoningStep[] = [{
      id: "s1" as never, type: "observation", content: "[preview] item1 only", timestamp: new Date(),
      metadata: { storedKey: "_tool_result_1", observationResult: { toolName: "web-search" } as never },
    }];
    const scratch = new Map([["_tool_result_1", "item1 $10  item2 $9,999"]]);
    const corpus = buildEvidenceCorpusFromSteps(steps, scratch);
    expect(corpus).toContain("9,999"); // figure past the preview cutoff is present
  });
});
