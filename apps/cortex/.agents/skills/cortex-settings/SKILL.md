---
name: cortex-settings
description: Read and update non-secret Cortex preferences (theme, motion, defaults, notifications, voice, storage, developer), inspect key presence booleans, calibration, and approval-gated budget caps.
---

# Cortex Settings

Inspect and manage Cortex configuration safely using these 4 flat tools:

- `get_cortex_settings_summary` — all non-secret preferences, providers, default provider/model, reachable Ollama models, budget spend utilization, voice/search flags, and key **presence booleans only** (never raw keys, tokens, cookies, or env values)
- `get_model_calibration` — shipped/learned calibration settings, observation summary, entropy thresholds, and bandit stats for a `model`
- `update_cortex_preference` — update a single non-secret preference (`theme`, `motion`, `defaultProvider`, `defaultModel`, `ollamaEndpoint`, `notificationLevel`, `notificationsEnabled`, `runRetentionDays`, `debugMode`, `tooltipsEnabled`, `voiceLanguage`, `voiceMicMode`, `voiceAutoSend`, `voiceSilenceMs`, `voiceRate`, `voiceBrowserVoice`, `voiceAutoSpeak`, `voiceBargeIn`); applies live in the browser
- `update_budget_limit` — create or update a spend budget cap (`global`, `agent`, or `model`; `run`, `day`, or `month`); **always requires user approval**

## Rules

1. Never request, accept, store, or echo API keys, tokens, cookies, or secret env values.
2. Report key state only as configured booleans (`true`/`false`), never secret values.
3. Prefer `get_cortex_settings_summary` before proposing budget or preference changes.
