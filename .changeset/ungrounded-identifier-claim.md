---
"@reactive-agents/reasoning": patch
---

An answer that states an identifier no source of the run holds is now treated as an unbacked claim.

A QA run reported success with a fabricated `messageId` (`peer_1a2b3c4d5e6f7890`) and no tool call, then repeated it on the next chat turn although the real call had returned a different id. The verifier (check `output-not-unbacked-action-claim`) now rejects, and the exit gate denies, a final answer that states an identifier-shaped value (a `prefix_hex` token with 12 or more hex digits, a UUID, a 16 or more digit hex run such as a hash or git sha, or a 26-character ULID) that appears in no tool result, task text, system prompt, carried context or earlier conversation. It uses the same correction path as an unbacked tool-result claim: one correction turn, then a labelled partial, never `success`.

Never counted: placeholders (few distinct characters or a digit sequence such as `0123456789abcdef`), a sentence that negates, asks or offers an example, and a task that asks for generated or sample values. The model's own earlier words in the run do not ground an id. The fabrication guard (`.withFabricationGuard("off")`) switches the check off.
