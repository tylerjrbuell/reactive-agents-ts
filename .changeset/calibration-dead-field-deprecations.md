---
"@reactive-agents/llm-provider": patch
---

Deprecate the `ModelCalibration` fields that change nothing: `steeringCompliance` (no reader), `knownToolAliases` and `knownParamAliases` (every tool-healing call site passes empty maps). They carry `@deprecated` JSDoc now and will be removed in the next minor release. No runtime behavior changes.

The `calibration.ts` module docs now describe the real lookup: exact normalized file name (shipped record, then `~/.reactive-agents/calibrations/`), the digest staleness check, and that an unprobed model gets no record (there is no family fallback). They also note that `steeringCompliance`, `systemPromptAttention` and `optimalToolResultChars` are identical across all 9 shipped records because of the old probe scorer, not because the models agree.
