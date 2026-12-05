---
type: plan
status: active
created: 2026-12-05
tags: [adoption, dx, onboarding, verification, local-models, diagnose, feature-freeze]
---

# New-user path audit: every first-run path works, from the published packages

**Owner request (2026-12-05):** under the feature freeze ([[../../Decisions/2026-12-05-adoption-focus-feature-freeze]]), find and remove all adoption friction. Verify every new-user path end to end, polish existing features, and make the standout capabilities (failure diagnosis, run verification, local models) durable and ready for users. Nothing new is added.

## Rules for every audit

- Test what a stranger gets: the **published** npm packages (currently 0.20.1) in a clean directory outside the repo, not workspace `src`. Note the version tested.
- Both runtimes where the path claims both: Bun and Node 22.5+.
- Keyless first (test provider, Ollama). Frontier keys only where a path requires them.
- Record each friction point as: path, step, what happened (exact output), expected, severity (blocks / confuses / cosmetic), owning package.
- Fix in the owning package through its warden, with a test or doc check that pins it. Fixes ship as patch releases.

## Paths

| # | Path | Auditor | Status |
|---|---|---|---|
| P1 | `bunx create-reactive-agent` / `npm create reactive-agent`: every template, then install, first run, no key | dx-warden | open |
| P2 | `rax` CLI first use: `rax --help`, `rax init`/run, `rax cortex`, `rax-diagnose cause` on the run just made | dx-warden | open |
| P3 | Docs quickstart, first-agent tutorial, local-models guide, `cookbook/local-agent-ollama`: every code block run as written | docs-warden | open |
| P4 | Root README and npm README examples run as written; links resolve; claims match behaviour | docs-warden | open |
| P5 | StackBlitz template boots and runs keyless | dx-warden | open |
| P6 | Local models: quickstart and the core examples on small Ollama models (one bench at a time, pinned worktree) | harness-warden | open |
| P7 | Failure diagnosis: labelled failed runs; rate at which `rax-diagnose cause` names the right cause; output readable by a newcomer | harness-warden | open |
| P8 | Run verification: `result.receipt` verdicts and `.withVerification()` on the documented examples behave as the docs say | harness-warden + eval-warden | open |
| P9 | Cortex from npm: `rax cortex` on a clean machine, first chat, first run view | cortex-warden | open |

## Done when

Every path above runs from the published packages with no blocking or confusing friction, each fix is pinned, and the findings and numbers (P6, P7) are recorded in `wiki/Research/` with the version tested.
