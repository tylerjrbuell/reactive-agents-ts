import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { matchesGlob } from "./glob.ts"

/**
 * Offline check for `github.com/<this repo>/(blob|tree)/main/<path>` links in shipped docs.
 *
 * `main` only moves at release time, so a docs link to a file that exists on `dev` but not yet on `main`
 * is a 404 for readers until the next release. The CI link checker (lychee) catches it only on GitHub
 * (run 46934769330, 2026-12-02); the local CI mirror skips lychee. This check reads `origin/main` from the
 * local object store (`git cat-file --batch-check`): no network, one git call.
 */

/** Docs whose GitHub links readers follow: the docs site content, the README, the public agent skills. */
export const DOCS_LINK_GLOBS: readonly string[] = ["apps/docs/src/content/**", "README.md", "apps/docs/skills/**"]

/** One link whose path is absent on `origin/main`. */
export interface DeadMainLink {
  file: string
  line: number
  url: string
  path: string
  /** True when the path exists on `origin/dev` (so `blob/dev` is the fix). */
  onDev: boolean
}

/** Outcome: skipped (no `origin` GitHub remote or no `origin/main`), or the dead links and the link count. */
export type MainLinkScan = { skipped: string } | { dead: DeadMainLink[]; links: number; files: number }

function git(root: string, args: readonly string[], input?: string): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  })
}

/** `owner/repo` (lowercase) from a GitHub remote URL (https or ssh), or undefined. */
export function githubSlug(remoteUrl: string): string | undefined {
  const m = /github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remoteUrl.trim())
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined
}

/** Every `blob|tree/main/<path>` link to `slug` in `text`, with its 1-based line and repo path (anchor and query dropped, URL-decoded). */
export function mainLinks(text: string, slug: string): { line: number; url: string; path: string }[] {
  const out: { line: number; url: string; path: string }[] = []
  const re = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:blob|tree)\/main\/([^\s)\]"'<>`]+)/g
  text.split("\n").forEach((l, i) => {
    for (const m of l.matchAll(re)) {
      if (`${m[1]}/${m[2]}`.toLowerCase() !== slug) continue
      const raw = (m[3] ?? "").replace(/[#?].*$/, "").replace(/[.,;:]+$/, "").replace(/\/+$/, "")
      let path = raw
      try {
        path = decodeURIComponent(raw)
      } catch {
        // keep the raw path
      }
      if (path.length > 0) out.push({ line: i + 1, url: m[0], path })
    }
  })
  return out
}

/** Which of `paths` exist at `ref`, via one `git cat-file --batch-check` call. */
function existing(root: string, ref: string, paths: readonly string[]): Set<string> {
  if (paths.length === 0) return new Set()
  const out = git(root, ["cat-file", "--batch-check"], paths.map((p) => `${ref}:${p}`).join("\n") + "\n").split("\n")
  const found = new Set<string>()
  paths.forEach((p, i) => {
    if (!/ missing$/.test(out[i] ?? " missing")) found.add(p)
  })
  return found
}

/**
 * Tracked plus untracked non-ignored files under the globs' literal prefixes (`apps/docs/skills/**` ->
 * `apps/docs/skills`). Listing only these dirs, not the whole repo, keeps the check inside the pre-commit budget.
 */
function docFiles(root: string, globs: readonly string[]): string[] {
  const specs = [...new Set(globs.map((g) => g.split(/[*?]/)[0]?.replace(/\/+$/, "") ?? "").filter((s) => s.length > 0))]
  if (specs.length === 0) return []
  const list = (extra: readonly string[]): string[] => git(root, ["ls-files", "-z", ...extra, "--", ...specs]).split("\0").filter((p) => p.length > 0)
  return [...new Set([...list([]), ...list(["--others", "--exclude-standard"])])].sort()
}

function hasRef(root: string, ref: string): boolean {
  try {
    git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])
    return true
  } catch {
    return false
  }
}

/** Scan the docs for `main` links to this repo whose path is not on `origin/main`. Skips cleanly without `origin/main`. */
export function scanMainLinks(root: string, globs: readonly string[] = DOCS_LINK_GLOBS): MainLinkScan {
  let slug: string | undefined
  try {
    slug = githubSlug(git(root, ["remote", "get-url", "origin"]))
  } catch {
    return { skipped: "no origin remote" }
  }
  if (slug === undefined) return { skipped: "origin is not a GitHub remote" }
  if (!hasRef(root, "refs/remotes/origin/main")) return { skipped: "no origin/main ref (git fetch origin main to enable)" }
  const files = docFiles(root, globs).filter((f) => globs.some((g) => matchesGlob(f, g)) && /\.(?:mdx?|astro|ts|tsx|json|ya?ml|txt)$/.test(f))
  const found: { file: string; line: number; url: string; path: string }[] = []
  for (const file of files) {
    let text: string
    try {
      text = readFileSync(join(root, file), "utf8")
    } catch {
      continue
    }
    for (const l of mainLinks(text, slug)) found.push({ file, ...l })
  }
  const paths = [...new Set(found.map((f) => f.path))]
  const onMain = existing(root, "refs/remotes/origin/main", paths)
  const missing = paths.filter((p) => !onMain.has(p))
  const onDev = hasRef(root, "refs/remotes/origin/dev") ? existing(root, "refs/remotes/origin/dev", missing) : new Set<string>()
  const dead = found.filter((f) => !onMain.has(f.path)).map((f) => ({ ...f, onDev: onDev.has(f.path) }))
  return { dead, links: found.length, files: files.length }
}
