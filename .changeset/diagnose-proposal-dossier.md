---
"@reactive-agents/diagnose": minor
---

New `rax-diagnose dossier [dir] [--real] [--json] [--top=N] [--evidence-limit=N]` command. It reads the same traces as `attribute --all`, keeps failed runs attributed to the harness, groups them by reason and prints ranked, evidence-linked improvement proposals (markdown, or JSON with `--json`). Rank is the reason's run count weighted by attribution confidence (decisive 1, probable 0.5, insufficient-trace 0.25); the rule is printed in every output. Each proposal links the trace paths, run ids and evidence events behind it. Zero tokens: no model calls. Reports counts and evidence only; it claims no lift. Exports `buildDossier`, `renderDossierMarkdown` and `dossierCommand`.
