---
"@reactive-agents/cortex": minor
---

Cortex spend budgets and alerts. Set a USD limit for all runs, one agent or one model, per run, per day or per month (UTC), with a warning threshold (default 80%). The Costs page and Settings list each budget with its spend, state, reset time and pace; a toast, a persistent banner and a top-bar badge say when a budget is near or at its limit. A per-run cap is the framework's own `.withBudget({ costLimit, warningRatio })`, so the harness stops the run (the run header says "Stopped by budget: $X cap"). A used-up day or month budget blocks new runs and chat turns with a plain message and an explicit "Override once" confirm (single use, recorded). Local models never count and are never blocked; a model with no known price adds no dollars. A month budget keeps counting runs that retention has since dropped.
