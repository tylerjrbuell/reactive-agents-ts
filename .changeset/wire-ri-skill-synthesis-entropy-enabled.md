---
"@reactive-agents/reactive-intelligence": patch
---

Honor `learning.skillSynthesis` (skipping skill synthesis when `false` while keeping calibration and bandit updates active) and `entropy.enabled` (omitting `EntropySensorService` and the calibration-drift subscriber when `false`) in `createReactiveIntelligenceLayer`, with per-key merging of `entropy` and `learning` defaults.
