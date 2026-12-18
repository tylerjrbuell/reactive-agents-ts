import type { CheckEntry } from "./manifest.ts"
import { loadCatalog, staleEntries, uncatalogued } from "./catalog.ts"
import { loadChecks } from "./manifest.ts"
import { distTagDeps, workspaceManifests, type DistTagDep } from "./dist-tag-deps.ts"
import { docCommandDrift } from "./doc-drift.ts"
import { scanMainLinks } from "./docs-main-links.ts"
import { loadRules, ruleProblems } from "./hook-rules.ts"
import { manifestHealth } from "./manifest-expiry.ts"
import { loadOwnership, nameAll, ownershipProblems } from "./ownership.ts"
import { agentsTreeDrift, factsCheck, factsNext } from "./package-registry.ts"
import { evaluateRatchets, isViolation } from "./ratchet.ts"
import { loadPlacement, placementAudit, placementProblems } from "./placement.ts"
import { auditSkills, syncWardenParagraphs, type SkillProblem } from "./skills.ts"
import { checkWardenCoverage } from "./warden-coverage.ts"
import { storeVerdict } from "./warden-memory.ts"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import type { UnshippedLoad } from "./shipped-assets.ts"

/**
 * `shipped-assets` parses TypeScript; loading `typescript` costs ~130 ms, and every hook call goes
 * through cli.ts -> check.ts -> this module. Load it only when the check runs.
 */
const loadShippedAssets = (): typeof import("./shipped-assets.ts") =>
  createRequire(import.meta.url)("./shipped-assets.ts") as typeof import("./shipped-assets.ts")

/** `workflow-invariants` parses YAML; same lazy load, so hook calls do not pay for the `yaml` package. */
const loadWorkflowInvariants = (): typeof import("./workflow-invariants.ts") =>
  createRequire(import.meta.url)("./workflow-invariants.ts") as typeof import("./workflow-invariants.ts")

/** `domain-neutral-tools` parses TypeScript too; same lazy load. */
const loadDomainNeutral = (): typeof import("./domain-neutral.ts") =>
  createRequire(import.meta.url)("./domain-neutral.ts") as typeof import("./domain-neutral.ts")

/**
 * Deterministic fixers, by builtin check id: `bun run repo check --only <id> --fix` runs the fixer, then the check.
 * Each returns the repo paths it changed.
 */
export const fixers: Readonly<Record<string, (root: string) => readonly string[]>> = {
  "skills-valid": syncWardenParagraphs,
}

/** Outcome of a builtin check. */
export interface BuiltinResult {
  ok: boolean
  output: string
  /** Command to run next, replacing the generic `check --only` hint on failure. */
  next?: string
}

/** Inputs a builtin may need beyond the repo root; injected at the CLI edge so builtins stay pure. */
export interface BuiltinCtx {
  /** ISO `YYYY-MM-DD`. */
  today: string
  /** Registered `repo` command names. */
  commandNames: readonly string[]
}

/** A builtin check, referenced from `checks.json` as `builtin:<name>`. */
export type Builtin = (root: string, entry: CheckEntry, ctx: BuiltinCtx) => BuiltinResult

/** Builtin checks by name. Add new in-process checks here and register them in `checks.json`. */
export const builtins: Readonly<Record<string, Builtin>> = {
  /** Fails when a script in catalog scope has no `catalog.json` entry, or an entry points at nothing. */
  "catalog-coverage": (root) => {
    const catalog = loadCatalog(root)
    const missing = uncatalogued(root, catalog, loadChecks(root))
    const stale = staleEntries(root, catalog)
    const lines = [...missing.map((m) => `uncatalogued: ${m}`), ...stale.map((id) => `stale catalog entry: ${id}`)]
    if (lines.length === 0) return { ok: true, output: `catalog covers ${catalog.length} entries` }
    const next =
      missing.length > 0
        ? `add ${nameAll(missing)} to tools/repo/catalog.json (kind + summary)`
        : `remove ${nameAll(stale)} from tools/repo/catalog.json`
    return { ok: false, output: lines.join("\n"), next }
  },

  /**
   * File placement: validates `placement.json` (examples), then fails on any tracked file that breaks a rule
   * and is not in `grandfathered`, or on a grandfathered path that is gone or now fine (the list only shrinks).
   */
  placement: (root) => {
    try {
      const { rules, grandfathered } = loadPlacement(root)
      const problems = placementProblems(rules)
      if (problems.length > 0)
        return { ok: false, output: problems.map((p) => p.message).join("\n"), next: (problems[0] as { next: string }).next }
      const a = placementAudit(root, rules, grandfathered)
      if (a.fresh.length === 0 && a.stale.length === 0)
        return { ok: true, output: `${rules.length} placement rules hold; ${a.tolerated} grandfathered` }
      const canon = new Map(rules.map((r) => [r.id, r.canonical]))
      const lines = [
        ...a.fresh.map((f) => `misplaced (${f.ruleId}): ${f.path}`),
        ...a.stale.map((p) => `stale grandfathered entry: ${p}`),
      ]
      const first = a.fresh[0]
      const next =
        first !== undefined
          ? `move ${first.path} to ${canon.get(first.ruleId) ?? "its canonical location"} (bun run repo place ${first.path})`
          : `remove ${a.stale[0] as string} from tools/repo/placement.json#grandfathered`
      return { ok: false, output: lines.join("\n"), next }
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e), next: "fix tools/repo/placement.json" }
    }
  },

  /** Fails when any ceiling declared in the entry's `ratchet` is exceeded by its measurement. */
  ratchet: (root, entry) => {
    const rows = evaluateRatchets(root, [entry])
    const lines = rows.map((r) =>
      r.old === undefined
        ? `${r.constant}: measured ${r.measured}, unpinned (no ceiling in ${r.file})`
        : `${r.constant}: measured ${r.measured}, ceiling ${r.old}${r.measured > r.old ? " (OVER)" : ""}`,
    )
    return { ok: !rows.some(isViolation), output: lines.join("\n") }
  },

  /** Fails when a packages/* or apps/* dir has no ownership row, or a row is malformed. */
  "ownership-coverage": (root) => {
    const entries = loadOwnership(root)
    const problems = ownershipProblems(root, entries, new Set(loadChecks(root).map((c) => c.id)))
    if (problems.length === 0) return { ok: true, output: `ownership covers every workspace dir (${entries.length} rows)` }
    return { ok: false, output: problems.map((p) => p.message).join("\n"), next: (problems[0] as { next: string }).next }
  },

  /** Fails when a doc says `bun run repo <word>` and `<word>` is not a registered command. */
  "doc-command-drift": (root, _entry, ctx) => {
    const hits = docCommandDrift(root, ctx.commandNames)
    if (hits.length === 0) return { ok: true, output: "doc command mentions match registered commands" }
    return {
      ok: false,
      output: hits.map((h) => `${h.file}:${h.line}: unknown command "${h.command}"`).join("\n"),
      next: "rename to an existing command (bun run repo help)",
    }
  },

  /**
   * Fails when a workspace package is not registered where the full suite expects it: the AGENTS.md dependency
   * tree (both directions) and the docs framework facts (framework-facts.json current, a stability.json tier per
   * public package). Moves those test-suite-only failures into `repo check`.
   */
  "package-registry": (root) => {
    const { missing, dangling } = agentsTreeDrift(root)
    const facts = factsCheck(root)
    const lines = [
      ...missing.map((n) => `AGENTS.md dependency tree lacks on-disk package ${n}`),
      ...dangling.map((n) => `AGENTS.md dependency tree names ${n}, which has no packages/*/package.json`),
      ...(facts.ok ? [] : facts.lines),
    ]
    if (lines.length === 0) return { ok: true, output: "AGENTS.md tree, framework facts and stability tiers cover every package" }
    const next =
      missing.length > 0
        ? `add ${missing.map((n) => n.replace("@reactive-agents/", "")).join(", ")} to the AGENTS.md "### Package Dependency Tree" block as "<name> <- <its @reactive-agents deps>"`
        : dangling.length > 0
          ? `remove ${dangling.join(", ")} from the AGENTS.md dependency tree, or restore the package`
          : factsNext(facts.lines)
    return { ok: false, output: lines.join("\n"), next }
  },

  /** Fails when a skill, `.claude/skills` symlink or warden file drifts from the repo (see `auditSkills`). */
  "skills-valid": (root, _entry, ctx) => {
    const problems = auditSkills(root, ctx.commandNames)
    if (problems.length === 0) return { ok: true, output: "skills, symlinks and wardens consistent" }
    return {
      ok: false,
      output: problems.map((p) => `${p.skill}: ${p.problem}`).join("\n"),
      next: problems.some((p) => p.problem.includes("repo-tooling paragraph"))
        ? "bun run repo check --only skills-valid --fix"
        : `fix ${(problems[0] as SkillProblem).skill} (bun run repo check --only skills-valid)`,
    }
  },

  /** Fails when rules.json is malformed, or a rule lacks >=2 allow/deny examples or an example misbehaves. */
  "rules-valid": (root) => {
    try {
      const rules = loadRules(root)
      const problems = ruleProblems(rules)
      if (problems.length === 0) return { ok: true, output: `${rules.length} hook rules verified by their examples` }
      return { ok: false, output: problems.map((p) => p.message).join("\n"), next: (problems[0] as { next: string }).next }
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e), next: "fix tools/repo/rules.json" }
    }
  },

  /** Fails when the root or a workspace package.json pins a dependency to a dist-tag (`latest`, `next`, ...). */
  "no-dist-tag-deps": (root) => {
    try {
      const hits = distTagDeps(root)
      if (hits.length === 0) return { ok: true, output: `no dist-tag dependency specifiers in ${workspaceManifests(root).length} workspace manifests` }
      const first = hits[0] as DistTagDep
      return {
        ok: false,
        output: hits.map((h) => `${h.file}: ${h.field}.${h.name} = "${h.spec}" (dist-tag; a new publish breaks bun install --frozen-lockfile)`).join("\n"),
        next: `replace "${first.spec}" with a semver range in ${first.file} (e.g. "^<current version>"), then bun install and commit bun.lock`,
      }
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e), next: "fix the named package.json" }
    }
  },

  /** Fails when a published package's `src` loads a module-relative file (`new URL(.., import.meta.url)`, `join(<module dir>, ..)`) its build does not ship. */
  "shipped-assets": (root, _entry, ctx) => {
    try {
      const { unshippedLoads, triage } = loadShippedAssets()
      const { loads, scanned, packages } = unshippedLoads(root)
      const t = triage(loads, ctx.today)
      const fmt = (l: UnshippedLoad): string =>
        `${l.file}:${l.line}: loads ${l.candidates.map((c) => `"${c}"`).join(" | ")} relative to the module; from the published package that is ${l.resolved.join(" | ")}, which the build does not ship`
      const lines = [
        ...t.fresh.map(fmt),
        ...t.expired.map((x) => `${fmt(x.load)} (known, past ${x.known.until}; ${x.known.owner}: ${x.known.why})`),
        ...t.stale.map((k) => `stale KNOWN_UNSHIPPED entry (no longer violates; delete it): ${k.file} -> ${k.target}`),
        ...t.warned.map((x) => `warn: known until ${x.known.until} (${x.known.owner}): ${x.load.file}:${x.load.line} -> ${x.known.target}: ${x.known.why}`),
      ]
      if (t.fresh.length + t.expired.length + t.stale.length === 0)
        return {
          ok: true,
          output: [`no new unshipped module-relative loads in ${packages} published packages (${scanned} src files; ${t.warned.length} known)`, ...lines].join("\n"),
        }
      return {
        ok: false,
        output: lines.join("\n"),
        next:
          t.fresh.length + t.expired.length > 0
            ? "ship the file (tsup entry, or a `files` path the code also tries), or choose the path per layout as reasoning sandboxWorkerUrl does"
            : "delete the stale entry from KNOWN_UNSHIPPED in tools/repo/src/lib/shipped-assets.ts",
      }
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e), next: "fix the named file (package.json build script or tsup config)" }
    }
  },

  /** Fails when a workflow can start a deploy job from a ref its environment rejects, or a concurrency group can cancel or displace a deploy. */
  "workflow-invariants": (root) => {
    try {
      const { loadWorkflows, workflowProblems } = loadWorkflowInvariants()
      const workflows = loadWorkflows(root)
      const problems = workflowProblems(workflows)
      if (problems.length === 0)
        return { ok: true, output: `deploy jobs in ${workflows.length} workflows reachable only from refs their environments admit` }
      return {
        ok: false,
        output: problems.map((p) => `${p.file}: ${p.message}`).join("\n"),
        next: "fix the named workflow as the message says; exercise the change with workflow_dispatch on a branch before relying on it",
      }
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e), next: "fix the YAML in the named workflow (bash scripts/check-actionlint.sh)" }
    }
  },

  /**
   * Fails when code (not comments) under packages/*\/src names a specific MCP server or vendor tool family
   * (`if (tool.name.startsWith("notion"))`). Terms, exemptions and known couplings: tools/repo/domain-neutral.json.
   */
  "domain-neutral-tools": (root) => {
    try {
      const { auditDomainNeutral } = loadDomainNeutral()
      const a = auditDomainNeutral(root)
      if (a.fresh.length === 0 && a.stale.length === 0)
        return { ok: true, output: `no vendor or MCP server names in code across ${a.scanned} src files (${a.tolerated} exempt or known)` }
      const lines = [
        ...a.fresh.map((h) => `${h.file}:${h.line}: names "${h.term}" in code (${JSON.stringify(h.token)})`),
        ...a.stale.map((g) => `stale grandfathered entry (no longer hits; delete it): ${g.path} "${g.term}"`),
      ]
      return {
        ok: false,
        output: lines.join("\n"),
        next:
          a.fresh.length > 0
            ? "derive the behavior from the tool catalog and its schemas, not a server name; a platform adapter that must name its platform gets an exemption with a reason in tools/repo/domain-neutral.json (tooling-warden review)"
            : "delete the stale entry from grandfathered in tools/repo/domain-neutral.json",
      }
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e), next: "fix tools/repo/domain-neutral.json as the message says" }
    }
  },

  /**
   * Fails when a docs link `github.com/<this repo>/(blob|tree)/main/<path>` names a path absent on `origin/main`
   * (offline: reads the local `origin/main` ref; skips when it is absent). See `lib/docs-main-links.ts`.
   */
  "docs-main-links": (root) => {
    try {
      const r = scanMainLinks(root)
      if ("skipped" in r) return { ok: true, output: `skip: ${r.skipped}` }
      if (r.dead.length === 0) return { ok: true, output: `${r.links} blob/main links in ${r.files} docs files all exist on origin/main` }
      return {
        ok: false,
        output: r.dead
          .map((d) => `${d.file}:${d.line}: ${d.path} is not on origin/main (${d.onDev ? "exists on origin/dev: use blob/dev" : "not on origin/dev either: fix the path or remove the link"})`)
          .join("\n"),
        next: "point the link at blob/dev until the next release lands it on main, or remove it; git fetch origin main if origin/main is stale",
      }
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e), next: "bun run repo check --only docs-main-links" }
    }
  },

  /**
   * Fails when a PR changes files a warden owns and its body has no matching `## Warden coverage` row (or lists an
   * owned file under `Unwarded edits`). Reads PR_BASE_SHA, PR_HEAD_SHA (default HEAD) and PR_BODY from the env;
   * skips when PR_BASE_SHA is unset. Rules and format: `lib/warden-coverage.ts`, tools/repo/README.md.
   */
  "warden-coverage": (root) => {
    const base = process.env.PR_BASE_SHA ?? ""
    if (base.length === 0)
      return { ok: true, output: "warden-coverage: skipped (no PR context; set PR_BASE_SHA, PR_HEAD_SHA, PR_BODY to run locally)" }
    const head = process.env.PR_HEAD_SHA || "HEAD"
    const safeRef = /^[A-Za-z0-9][A-Za-z0-9._/~^-]*$/
    if (!safeRef.test(base) || !safeRef.test(head))
      return { ok: false, output: `warden-coverage: PR_BASE_SHA/PR_HEAD_SHA must be a sha or ref name (got ${JSON.stringify(base)} and ${JSON.stringify(head)})`, next: "set PR_BASE_SHA and PR_HEAD_SHA to commit shas" }
    let changed: string[]
    try {
      // --no-renames lists both sides of a rename; deletions are included by default.
      const out = execFileSync("git", ["diff", "--name-only", "--no-renames", `${base}...${head}`], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      })
      changed = out.split("\n").filter((l) => l.length > 0)
    } catch (e) {
      const msg = e instanceof Error ? e.message.split("\n")[0] : String(e)
      return {
        ok: false,
        output: `warden-coverage: git diff ${base}...${head} failed: ${msg}`,
        next: "fetch full history (actions/checkout fetch-depth: 0) so both shas and their merge base exist, then re-run",
      }
    }
    return checkWardenCoverage({ changed, body: process.env.PR_BODY ?? "", entries: loadOwnership(root) })
  },

  /**
   * Fails when a `.claude/wardens/memory/<dir>` names no declared warden, a MEMORY.md breaks the cap, or any file in
   * the store matches the pre-commit secret regex. Same logic as `repo warden-memory check` (`lib/warden-memory.ts`).
   */
  "warden-memory": (root) => {
    try {
      return storeVerdict(root)
    } catch (e) {
      return { ok: false, output: e instanceof Error ? e.message : String(e), next: "bun run repo warden-memory check" }
    }
  },

  /** Fails on a bad/missing `schemaVersion` in any manifest or an entry 30+ days past `reviewBy`; warns before that. */
  "manifest-expiry": (root, _entry, ctx) => {
    const h = manifestHealth(root, ctx.today)
    const lines = [
      ...h.schemaErrors,
      ...h.fail.map((x) => `past reviewBy + 30 days: ${x}`),
      ...h.warn.map((x) => `warn: past reviewBy: ${x}`),
    ]
    if (h.schemaErrors.length === 0 && h.fail.length === 0)
      return { ok: true, output: lines.length > 0 ? lines.join("\n") : "manifests current" }
    return {
      ok: false,
      output: lines.join("\n"),
      next: h.schemaErrors.length > 0 ? "set schemaVersion to 1 in the named manifest" : "bump reviewBy in the named manifest after reviewing the entry",
    }
  },
}
