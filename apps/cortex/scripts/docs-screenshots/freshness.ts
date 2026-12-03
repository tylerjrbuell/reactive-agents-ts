/**
 * Freshness of the docs screenshots against the Cortex UI. A shot is current when no commit has changed the UI
 * source since the commit it was captured at (`uiCommit` in the manifest). Used by `run.ts` (stamps the commit,
 * refuses a UI build older than the source) and by `apps/cortex/tests/docs-screenshots.test.ts` (the check).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** What the UI is made of: a change here can change a screenshot. Test files cannot. */
export const UI_SOURCE_PATHS = ["apps/cortex/ui/src", "apps/cortex/ui/static", ":(exclude)apps/cortex/ui/src/**/*.test.ts"] as const;

function git(repoRoot: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/** Short sha of the newest commit that changed the UI source; `undefined` outside a git checkout. */
export function uiHeadCommit(repoRoot: string): string | undefined {
  const sha = git(repoRoot, ["log", "-1", "--format=%h", "--", ...UI_SOURCE_PATHS]);
  return sha ? sha : undefined;
}

/**
 * The commits that changed the UI source after `since` (newest first, `sha subject`). `undefined` when git cannot
 * answer: not a checkout, or `since` is not in the history (a shallow clone), so a caller can skip, never guess.
 */
export function uiCommitsSince(repoRoot: string, since: string): readonly string[] | undefined {
  if (!/^[0-9a-f]{7,40}$/.test(since)) return undefined;
  const out = git(repoRoot, ["log", "--format=%h %s", `${since}..HEAD`, "--", ...UI_SOURCE_PATHS]);
  if (out === undefined) return undefined;
  return out === "" ? [] : out.split("\n");
}

/** UI source files with uncommitted changes (the capture would show them, the stamped commit would not). */
export function uiUncommitted(repoRoot: string): readonly string[] {
  const out = git(repoRoot, ["status", "--porcelain", "--", ...UI_SOURCE_PATHS]);
  return out ? out.split("\n").map((l) => l.slice(3)) : [];
}

/**
 * UI source files newer than the built UI (`ui/build/index.html`): the capture would show an older UI than the
 * source. Returns `undefined` when there is no build at all.
 */
export function sourcesNewerThanBuild(cortexRoot: string): readonly string[] | undefined {
  const built = join(cortexRoot, "ui/build/index.html");
  if (!existsSync(built)) return undefined;
  const builtAt = statSync(built).mtimeMs;
  const newer: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (!e.name.endsWith(".test.ts") && statSync(p).mtimeMs > builtAt) newer.push(p.slice(cortexRoot.length + 1));
    }
  };
  for (const d of ["ui/src", "ui/static"]) if (existsSync(join(cortexRoot, d))) walk(join(cortexRoot, d));
  return newer;
}
