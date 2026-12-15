/** Variables git hooks export that pin git to the hooked checkout (a linked worktree sets `GIT_DIR`). */
export const REPO_PINNING_GIT_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const

/**
 * `env` without the variables that bind git to one repository. Inside a git hook `GIT_DIR` is set and
 * overrides `git -C <dir>`: git then takes `<dir>` as the work tree (absolute `GIT_DIR`) or fails to find
 * the repo (relative `GIT_DIR`). Pass this env to any git call whose `-C`/`cwd` must decide the repo.
 * Under the pre-push hook of a linked worktree, `repo ci`'s mirror clone and checkout would otherwise act
 * on the pushing worktree instead of the fresh clone, run every step in a wrong tree and block the push.
 */
export function withoutRepoPinningGitEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env }
  for (const k of REPO_PINNING_GIT_VARS) delete out[k]
  return out
}
