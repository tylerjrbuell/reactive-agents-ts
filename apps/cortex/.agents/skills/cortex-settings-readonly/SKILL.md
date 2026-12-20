---
name: cortex-settings-readonly
description: Read-only, secret-safe summary of Cortex providers, default model, Ollama models, budgets, voice/search flags, and model calibration.
---

# Cortex Settings (Read-Only)

Inspect Cortex configuration safely using these 2 flat read-only tools:

- `get_cortex_settings_summary` — configured providers, default provider/model, reachable Ollama models, budget spend utilization, voice/search flags, and key **presence booleans only** (never raw keys, tokens, cookies, or env values)
- `get_model_calibration` — shipped/learned calibration settings, observation summary, entropy thresholds, and bandit stats for a `model`

## Rules

1. Strictly read-only: this pack never mutates settings or keys.
2. Report key state only as configured booleans (`true`/`false`), never secret values.
