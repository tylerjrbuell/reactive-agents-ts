/**
 * Standing constraints every MissionBrief carries (`.agents/skills/mission-brief/SKILL.md`, "Standing
 * constraints"). A brief that omits one invites the warden to do it: on 2026-12-02 three wardens ran the
 * unapproved docs metrics sync because their briefs did not forbid it. `repo warden-report --brief`
 * warns on each one a brief does not mention. The skill's block must list every `text` verbatim (pinned
 * in tools/repo/tests/warden-report.test.ts), so the two cannot drift.
 */

/** One standing constraint: the line to paste, and the words that show a brief already covers it. */
export interface StandingConstraint {
  id: string
  text: string
  mentions: RegExp
}

/** The constraints, in the order the skill lists them. */
export const STANDING_CONSTRAINTS: readonly StandingConstraint[] = [
  { id: "no-commit", text: "No commits, pushes or tags; the parent integrates.", mentions: /\bcommit/i },
  { id: "edit-tool", text: "Edit files with the Edit tool (Write for new files); no sed -i or scripted edits.", mentions: /\bEdit tool\b/i },
  { id: "no-stash", text: "Never git stash.", mentions: /\bstash/i },
  {
    id: "no-docs-metrics",
    text: "Do not run `bun run --cwd apps/docs metrics` or `metrics:sync-readme` (owner approval pending).",
    mentions: /\bmetrics\b/i,
  },
  { id: "no-main-dist", text: "From a worktree, never rebuild or touch the main checkout's dist or node_modules.", mentions: /\bmain checkout|\bdist\b/i },
  { id: "no-live-models", text: "No live model calls unless this brief allows them.", mentions: /\blive model|\bmodel calls?\b/i },
  { id: "decision-rule", text: "State the decision rule before measuring.", mentions: /\bdecision rule\b/i },
  {
    id: "memory-load",
    text: "First action: run `bun run warden memory load <your warden name>` and apply what it prints.",
    mentions: /\bmemory load\b/i,
  },
]

/** The last `<key>:` block (fenced or bare, by indentation) in `text`, or null. */
export function yamlBlock(text: string, key: string): string | null {
  const lines = text.split(/\r?\n/)
  const head = new RegExp(`^\\s*${key}:\\s*(?:#.*)?$`)
  let start = -1
  lines.forEach((l, i) => {
    if (head.test(l)) start = i
  })
  if (start < 0) return null
  const indent = (lines[start] as string).search(/\S/)
  const body: string[] = [(lines[start] as string).slice(indent)]
  for (const l of lines.slice(start + 1)) {
    if (l.trim().length === 0) {
      body.push("")
      continue
    }
    if (l.search(/\S/) <= indent) break
    body.push(l.slice(indent))
  }
  return body.join("\n")
}

/** Standing constraints the brief text does not mention anywhere. */
export function missingConstraints(brief: string): StandingConstraint[] {
  return STANDING_CONSTRAINTS.filter((c) => !c.mentions.test(brief))
}
