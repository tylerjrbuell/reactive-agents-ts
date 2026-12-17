---
"@reactive-agents/llm-provider": patch
---

The default Gemini model is now `gemini-3.6-flash`. The refreshed price snapshot no longer lists `gemini-2.5-flash`, so the old default would have run unpriced. Pass `.withModel("gemini-2.5-flash")` to keep it (its cost is then reported as unknown).
