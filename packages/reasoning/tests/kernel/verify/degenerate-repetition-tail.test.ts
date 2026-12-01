// Run: bun test packages/reasoning/tests/kernel/verify/degenerate-repetition-tail.test.ts --timeout 20000
//
// N4b (audit wiki/Research/Harness-Reports/2026-12-01-n4-repetition-veto-false-reject.md,
// "Known recall gap"): two recorded replies opened with real text and then looped
// to the end. They shipped as `success` because the whole-text repeated share was
// diluted by the opening: 01M6HTJEEGKHFT4KWCAJMCVCP9 (qwen3:4b) scored 0.897 and
// 01M6Y4DHEZ1SNHVF6RQ0DR04VH scored 0.786, both under the 0.90 bar.
//
// Fixtures are reconstructed from each trace's run-completed.output: the opening
// is copied verbatim, and the loop unit is the exact repeating block. Reply B keeps
// its full opening and its original 196 repeats. Reply A's 964-word opening is
// trimmed to its first 200 words, so the repeat count is scaled to keep the
// original opening share (13%). Both fixtures score under 0.90 on the whole text,
// which is the shape that slipped through.
//
// RED-ON-CUT (proven 2026-11-30, restored): in degenerate-repetition.ts, drop the
// tail-window score (judge the whole text only) -> both "rejects" pins and the
// verifier pin fail.
import { describe, expect, it } from "bun:test";
import { detectDegenerateRepetition } from "../../../src/kernel/capabilities/verify/degenerate-repetition.js";
import { defaultVerifier } from "../../../src/kernel/capabilities/verify/verifier.js";

// 01M6HTJEEGKHFT4KWCAJMCVCP9: a report task; the model's reasoning loops on one
// sentence about a row count until the output ends mid-sentence.
const OPENING_A = `Okay, let's tackle this. The user wants a report based on the employees.csv data. The main points from the execution results are the key metrics analysis.

First, the average salary is $132,686. I need to make sure that's correctly stated. Then, the department distribution: the sample data shows all employees in Engineering, but the note says the full dataset might have others. So I should mention that the sample is homogeneous but the full data might vary.

Performance trends: the scores go from 2.4 to 3.0, with higher tenure generally correlating with higher scores, but there are exceptions. For example, someone with 6 years has a 2.4, which is lower than someone with 5 years. So that's a point to note.

Actionable insights: departmental homogeneity, performance incentives, and salary benchmarking. The user is leadership, so they might be concerned about departmental structure, employee retention, and competitiveness of salaries.

Wait, the sample data has 44 entries, but the employee IDs go up to 050. Let me check: from EMP-001 to EMP-050, that's 50 entries. But in the execution results, step 1 lists 50 entries. However, in step 2, the report mentions 44 employees. Maybe there's a discrepancy. But the user's data has `;
const UNIT_A =
  "50 employees, but the report says 44. However, the user's instruction says to only use the evidence from the results. Therefore, the report's statement about 44 employees is part of the evidence, but the data shows 50 entries. Therefore, the correct answer is to state that the sample data has ";
const REPLY_A = OPENING_A + UNIT_A.repeat(27);

// 01M6Y4DHEZ1SNHVF6RQ0DR04VH: a recommendation task; a real list, then one list
// item repeated until the output ends.
const OPENING_B = `The user is asking for other movies/shows similar to "Prep & Landing." Let me think about what makes Prep & Landing unique:

1. Christmas-themed animated content
2. Behind-the-scenes/operations comedy (workplace comedy angle)
3. Disney Animation Studios / Disney Television Animation
4. Lighthearted, family-friendly
5. Half-hour specials format
6. Christmas elves, North Pole setting

Let me think of similar shows/movies:

1. **Arthur: Christmas** (1998) - Christmas special, lighthearted
2. **Frosty the Snowman** - Christmas classic
3. **The Nutcracker and the Four Realms** (2018) - Christmas animated
4. **Santa's Little Helper** (2000) - Christmas animated
5. **Elf on the Shelf** - not really a movie
6. **The Santa Clause** franchise - live action but Christmas
7. **Klaus** (2019) - Netflix animated Christmas
8. **How the Grinch Stole Christmas** (2000 or 2018) - Christmas animated
9. **Arthur: Christmas** (1998)
10. **A Charlie Brown Christmas** - classic
11. **Santa's Little Helper** (2000)
12. **The Polar Express** (2004) - Christmas animated
13. **Winnie the Pooh: Christmas Time** (1992) - Disney Christmas special
14. **Mickey's Once Upon a Christmas** (1999) - Disney Christmas special
15. **Mickey's Christmas Carol** (1999) - Disney
16. **Mickey's Once Upon a Christmas** (1999)
17. **The Legend of Santa** (2010)
18. **Santa's Little Helper** (2000)
19. **Christmas with the Krabbs** - SpongeBob special
20. **The Santa Clause 2, 3** - sequels
21. **Klaus** (2019) - Netflix
22. **How the Grinch Stole Christmas! (2018)**
23. **The Nutcracker and the Four Realms**
24. **Santa Baby** - no
25. **The Snowman** (1982) - stop motion Christmas
26. **Willow** - no, not Christmas
27. **Arthur: Christmas**
28. **Mickey's Christmas Carol**
29. **Winnie the Pooh: Christmas Time**
30. **The Berenstain Bears: Christmas in the Big City**
31. **The Berenstain Bears: A Christmas Memory**
32. **The Berenstain Bears: Christmas at the Grinch's**
33. **The Berenstain Bears: Christmas Time at the Grinch's**

Let me think about what's most relevant:

**Closest matches (behind-the-scenes/operations Christmas comedy):**
- There aren't many direct matches to the "workplace comedy" angle
- **Klaus** (2019) - behind the scenes of how Santa works, animated Christmas
- **The Santa Clause** - workplace comedy with Santa

**Disney Christmas specials:**
- Mickey's Christmas Carol (1999)
- Winnie the Pooh: Christmas Time (1992)
`;
const REPLY_B = OPENING_B + "- Mickey's Once Upon a Christmas (1999)\n".repeat(196);

const wordsOf = (t: string) => t.split(/\s+/).filter((w) => w.length > 0);

describe("N4b: a reply that opens with real text and then loops to the end is degenerate", () => {
  it("fixtures keep the shape that slipped through: whole-text share under 0.90", () => {
    // Sanity on the reconstruction, not on the detector: the opening dilutes the
    // whole-text score below the bar, and the reply is longer than the tail window.
    expect(wordsOf(REPLY_A).length).toBeGreaterThan(1000);
    expect(wordsOf(REPLY_B).length).toBeGreaterThan(1000);
    expect(detectDegenerateRepetition(REPLY_A).repeatedShare).toBeLessThan(0.9);
    expect(detectDegenerateRepetition(REPLY_B).repeatedShare).toBeLessThan(0.9);
  });

  it("rejects 01M6HTJEEGKHFT4KWCAJMCVCP9 (real opening, then a 50-word sentence loop)", () => {
    const r = detectDegenerateRepetition(REPLY_A);
    expect(r.degenerate).toBe(true);
    expect(r.tailRepeatedShare).toBeGreaterThanOrEqual(0.9);
  });

  it("rejects 01M6Y4DHEZ1SNHVF6RQ0DR04VH (real list, then one item repeated)", () => {
    const r = detectDegenerateRepetition(REPLY_B);
    expect(r.degenerate).toBe(true);
    expect(r.tailRepeatedShare).toBeGreaterThanOrEqual(0.9);
  });

  it("the terminal verifier rejects the opening-then-loop reply", () => {
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: REPLY_B,
      actionSuccess: true,
      task: "Recommend movies or shows similar to Prep & Landing.",
      priorSteps: [],
      terminal: true,
      toolsUsed: new Set(),
    });
    const check = r.checks.find((c) => c.name === "output-not-degenerate-repetition");
    expect(check?.passed).toBe(false);
    expect(check?.severity).toBe("reject");
    expect(r.verified).toBe(false);
  });

  it("CONTROL: a long distinct reply whose opening repeats is not degenerate", () => {
    // A loop that STOPS and is followed by real content is not judged by the tail.
    const realTail = Array.from({ length: 150 }, (_, i) => `Finding ${i}: row ${i * 7} has salary ${1000 + i * 13} and tenure ${i % 11} years.`).join("\n");
    const r = detectDegenerateRepetition(OPENING_A + UNIT_A.repeat(3) + realTail);
    expect(r.degenerate).toBe(false);
    expect(r.tailRepeatedShare).toBeLessThan(0.5);
  });
});
