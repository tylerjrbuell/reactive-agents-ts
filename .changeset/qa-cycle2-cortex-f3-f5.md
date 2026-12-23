---
"@reactive-agents/cortex": patch
---

Fix read-only posture enforcement for Autonomics tools and modal z-index layering (QA Cycle 2 F3, F5).

- **F3 (P1):** Classify all mutating Autonomics tool verbs (`run_autonomic`, `upsert`, `toggle`, `delegate`, `spawn`, `message`, `stop`, `clear`, `pin`, `tidy`) as mutating in `tool-posture.ts` (while keeping read-only tools unflagged), filter mutating Autonomics and worker tools out of `composeChatControlExtensions` in `read-only` posture, suppress `AUTONOMICS_SYSTEM_LINE` and bot delegation system lines in `read-only`, and gate `cortex-orchestration` out of `read-only` sessions in both `resolveChatOrchestrationSkills` and `permittedBuiltinCortexSkillNames`.
- **F5 (P2):** Lower `--cortex-z-toast` from `50` to `35` in `apps/cortex/ui/src/app.css` so open modal dialogs (`40`) and confirm dialogs (`45`) stack above bottom-right approval toasts while dropdown tooltips (`60`) stay on top.
