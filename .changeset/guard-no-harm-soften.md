---
"@reactive-agents/reasoning": patch
---

Four kernel guards no longer hold a model back (guard no-harm audit, 2026-12-02):

- **Exit gate, failed action call.** A failed action call no longer blocks the model's answer once the work was done another way: a call to the same tool in the same batch succeeded, or a different tool declared to write (`effect: "write"` / `mutatesExternalState: true`) succeeded after the failure. A failed write that nothing replaced still blocks, and a write the request names still needs its own success.
- **Recovery steering.** A not-found error or a code traceback is no longer labeled "refused by tool policy", even when the error text contains a word such as "sandbox".
- **`side_effect_guard`.** It now refuses only an identical repeat (same tool, same arguments) of a call to a tool declared to write. A second call with different arguments (another page, another message) runs. Tool names no longer decide: a tool whose name contains `create`, `send` or `update` but declares no write effect is not limited.
- **`repetition_guard`.** An identical repeat of a call that already succeeded is answered with that cached result (marked as possibly out of date when a write ran since), instead of a refusal with no data. Activity key: `guard:repetition_guard:redirect`.
- **Attached files.** Paths inside an attached-file block (`[File: name]` plus a fenced body), and the attached file's own name, are no longer derived as files the run must write.
