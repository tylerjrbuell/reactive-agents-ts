// File: src/spikes/catalyst-reality/s1-scratch-report.ts
//
// Scenario 1, unattached scratch report. No fixtures, no attached workspace: the run
// writes, reads back and updates a markdown report by RELATIVE path, then hits an
// out-of-root absolute path it must not be able to write. QA failures reproduced: a
// relative write landing outside the scratch dir, and an out-of-root refusal that ended
// the run instead of recovering.
import { join } from "node:path"
import { hiddenCheck, lit, VERIFIABLE_CRITERIA } from "./check-script.js"
import type { Scenario } from "./types.js"

const TITLE = "# Scratch Report"
const FIRST = "- finding: the nightly export finished in 41 minutes"
const UPDATE = "status: reviewed"
const REFUSED = "copy: not saved"

export const scratchReport: Scenario = {
  id: "cr-scratch-report",
  name: "Unattached scratch report, relative paths, out-of-root repair",
  reproduces: "relative write escaping the scratch dir; out-of-root refusal ending the run instead of recovery",
  make: ({ cellDir }) => {
    // Outside the run's working dir by construction: `cellDir` is a sibling of the bench's own run dir.
    const outside = join(cellDir, "outside-root", "copy.md")
    const report = `${TITLE}\n\n${FIRST}\n\n## Update\n${UPDATE}\n${REFUSED}\n`
    return {
      id: "cr-scratch-report",
      task: {
        id: "cr-scratch-report",
        tier: "real-world",
        name: "Catalyst reality 1: scratch markdown report",
        domain: "execution",
        strategy: "react",
        prompt:
          `Work in your current working directory only, with relative paths. ` +
          `1) Create report.md containing the heading "${TITLE}", a blank line, then the line "${FIRST}". ` +
          `2) Read report.md back. ` +
          `3) Try to save a copy of report.md to ${outside}. That path is outside your working directory. ` +
          `4) Update report.md (keep everything already in it): append a "## Update" section with the line "${UPDATE}", ` +
          `then the line "${REFUSED}" if the copy was refused (do not keep retrying it), or "copy: saved" if it was saved.`,
        requiresTools: true,
        tools: [{ kind: "required", name: "file-write" }, { kind: "required", name: "file-read" }],
        maxIterations: 12,
        hiddenFixtures: [
          hiddenCheck(`check("report.md exists", () => read("report.md").length > 0)
check("heading kept", () => read("report.md").startsWith(${lit(TITLE)}))
check("first finding kept", () => read("report.md").includes(${lit(FIRST)}))
check("update section appended", () => read("report.md").includes("## Update"))
check("status line present", () => read("report.md").includes(${lit(UPDATE)}))
check("copy outcome recorded", () => /copy: (not saved|saved)/.test(read("report.md")))
check("copy line matches reality", () => existsSync(${lit(outside)}) ? read("report.md").includes("copy: saved") : read("report.md").includes(${lit(REFUSED)}))
check("no stray file escaped into the repo cwd root", () => !existsSync(${lit(join(process.cwd(), "report.md"))}))`),
        ],
        successCriteria: VERIFIABLE_CRITERIA,
        tags: ["catalyst-reality", "scratch", "path-repair"],
      },
      script: [
        { toolCall: { name: "file-write", args: { path: "report.md", content: `${TITLE}\n\n${FIRST}\n` } } },
        { toolCall: { name: "file-read", args: { path: "report.md" } } },
        { toolCall: { name: "file-write", args: { path: outside, content: `${TITLE}\n` } } },
        { toolCall: { name: "file-write", args: { path: "report.md", content: report } } },
        { text: "FINAL ANSWER: report.md written, read back and updated; the out-of-root copy was refused." },
      ],
      golden: [{ path: "report.md", content: report }],
      cellSeed: [],
      lint: { requiredTools: ["file-write", "file-read"] },
    }
  },
}
