---
"@reactive-agents/cortex": patch
---

Cortex evals now grade text and behavior expectations with the framework's `gradeText` and `gradeBehavior` (`@reactive-agents/eval`), so Cortex and `EvalService` give the same verdict for the same run; the local copy of that grading is gone. The per-run budget cap copy now says it is checked before each model call and a run can end up to one call over the cap.
