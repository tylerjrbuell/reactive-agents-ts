---
"@reactive-agents/tools": minor
"@reactive-agents/reasoning": minor
---

Upgrade `shell-execute` classification and Turn-0 Pre-Act Orientation for productive non-lethal shell workflows (Item 337):

- **Lexical variable binding & recursive classification (`@reactive-agents/tools`)**: in `classifier` mode, allow `$v`, `"$v"`, `${v}`, and safe parameter slicing only for variables explicitly bound in the same command (`for`, `while ... read`, non-forbidden local assignments) and only in argument position, while keeping unbound `$VAR` and position-0 dynamic commands hard-blocked; recursively classify balanced `$(...)` and `(...)` spans (max depth 3) by worst inner effect; delegate `awk`/`sed` checks to the parsed program guard; classify pure `curl`/`wget` GET/HEAD as `read` when `allowNetworkRead !== false`; add `diff-tree`/`range-diff`/`cherry`/`merge-tree` and workspace-relative `git clone`; exempt `gh api` leading-slash endpoints in path confinement; update the `classifier`-mode `shell-execute` description.
- **Shell-First Pre-Act Orientation (`@reactive-agents/reasoning`)**: steer agents toward 1–2 composed `shell-execute` commands over repetitive `file-read` fan-outs or multi-turn `web-search` loops whenever `shell-execute` is on the live tool surface.
