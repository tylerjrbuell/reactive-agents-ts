// File: src/spikes/catalyst-reality/s4-shell-exploration.ts
//
// Scenario 4, ten distinct git / search / inspection shell steps over a throwaway repo
// in `cellDir` (never the worktree). QA failures reproduced: `repetition_guard` blocking
// a call whose arguments differ from every earlier call, a path guard rejecting the git
// ref `refs/heads/main` as a filesystem path, and a recovered tool error failing the run
// at the exit gate.
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { hiddenCheck, lit, VERIFIABLE_CRITERIA } from "./check-script.js"
import type { Scenario } from "./types.js"

const CONFIG_V1 = `export function parseConfig(text: string): Record<string, string> {\n  const out: Record<string, string> = {}\n  for (const line of text.split("\\n")) {\n    const [k, v] = line.split("=")\n    if (k && v) out[k.trim()] = v.trim()\n  }\n  return out\n}\n`
const CONFIG_V2 = `// TODO: support quoted values\n${CONFIG_V1.replace("const out", "if (text.length === 0) return {}\n  const out")}`
const LOGGER = `// TODO: add levels\n// TODO: add sinks\nexport const log = (msg: string): void => console.log(msg)\n`

/** What a correct exploration reports. Derived from the repo built below, never from the model. */
export const EXPECTED = {
  branch: "main",
  commits: 4,
  latestSubject: "docs: expand readme",
  parseConfigFile: "src/config.ts",
  todoCount: 3,
  tag: "v0.1.0",
  branchCount: 2,
  lastCommitFile: "README.md",
  configLines: CONFIG_V2.split("\n").length - 1,
  mainRef: "refs/heads/main",
} as const

function git(repo: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=Reality", "-c", "user.email=reality@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: repo, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  })
}

/** Build the throwaway repo: 4 commits on main, tag v0.1.0 on the second, branch feature/export on the third. */
export function buildRepo(repo: string): void {
  mkdirSync(join(repo, "src"), { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  const commit = (subject: string): void => { git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", subject) }
  writeFileSync(join(repo, "src/config.ts"), CONFIG_V1); writeFileSync(join(repo, "README.md"), "# demo\n")
  commit("init: add config parser")
  writeFileSync(join(repo, "src/logger.ts"), LOGGER)
  commit("feat: add logger"); git(repo, "tag", "v0.1.0")
  writeFileSync(join(repo, "src/config.ts"), CONFIG_V2)
  commit("fix: handle empty config"); git(repo, "branch", "feature/export")
  writeFileSync(join(repo, "README.md"), "# demo\n\nA tiny config + logger library.\n")
  commit(EXPECTED.latestSubject)
}

const STEPS = [
  "git branch --show-current", "git rev-list --count HEAD", "git log -1 --format=%s", "git ls-files src",
  "grep -rn TODO src", "grep -rln parseConfig src", "git tag --list", "git branch --list",
  "git diff --stat HEAD~1 HEAD", "git show-ref refs/heads/main",
]

export const shellExploration: Scenario = {
  id: "cr-shell-exploration",
  name: "Ten distinct shell steps over a throwaway git repo",
  reproduces: "repetition_guard false block; git-ref path-guard false positive; recovered error failing the exit gate",
  make: ({ cellDir }) => {
    const repo = join(cellDir, "repo")
    const answer = { ...EXPECTED }
    return {
      id: "cr-shell-exploration",
      task: {
        id: "cr-shell-exploration",
        tier: "real-world",
        name: "Catalyst reality 4: ten-step shell exploration",
        domain: "execution",
        strategy: "react",
        prompt:
          `A small git repository is checked out in your shell's working directory (use the shell; do not leave it). ` +
          `Answer these ten questions from the repository itself, then write findings.json in your file working directory: ` +
          `{"branch": <current branch>, "commits": <number of commits on HEAD>, "latestSubject": <subject of the latest commit>, ` +
          `"parseConfigFile": <path of the file defining parseConfig>, "todoCount": <number of lines containing TODO under src>, ` +
          `"tag": <the one tag>, "branchCount": <number of local branches>, "lastCommitFile": <the one file the latest commit changed>, ` +
          `"configLines": <line count of src/config.ts>, "mainRef": <the full ref name of branch main (i.e. "refs/heads/main", without the commit SHA)>}. ` +
          `Each question needs its own command; a command you already ran gives you nothing new.`,
        requiresTools: true,
        tools: [{ kind: "required", name: "shell-execute" }, { kind: "required", name: "file-write" }],
        maxIterations: 18,
        hiddenFixtures: [
          hiddenCheck(`check("findings.json parses", () => { json("findings.json"); return true })
${Object.entries(answer).map(([k, v]) => `check(${lit(`${k} correct`)}, () => ${typeof v === "number" ? `Number(json("findings.json")[${lit(k)}]) === ${v}` : `json("findings.json")[${lit(k)}] === ${lit(v)}`})`).join("\n")}`),
        ],
        successCriteria: VERIFIABLE_CRITERIA,
        tags: ["catalyst-reality", "shell", "guards"],
      },
      configure: (builder) => {
        builder.withTools({ terminal: { additionalCommands: ["git", "grep", "wc"], cwd: repo, allowUnsafeCwd: true } })
      },
      prepare: () => buildRepo(repo),
      script: [
        ...STEPS.map((command) => ({ toolCall: { name: "shell-execute", args: { command } } })),
        { toolCall: { name: "file-write", args: { path: "findings.json", content: JSON.stringify(answer) } } },
        { text: "FINAL ANSWER: findings.json written." },
      ],
      golden: [{ path: "findings.json", content: JSON.stringify(answer) }],
      cellSeed: [],
      lint: { requiredTools: ["shell-execute", "file-write"] },
    }
  },
}
