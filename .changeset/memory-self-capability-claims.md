---
"@reactive-agents/memory": patch
---

Memory no longer stores or recalls what the agent said about its own tools or access. Lines like "The assistant has no external tools" or "I have no access to your local filesystem" used to be saved as facts and recalled every turn, so an agent could refuse to use tools it actually had. What the agent can do now comes only from the current turn's tool list. Extraction drops these statements before storing. Bootstrap recall, the `memory.md` projection and memory search skip any that an older database already holds, and claim sentences are cut out of recalled episodes. Facts about the user's environment, such as "the user's files are in ~/Downloads", are kept. When recall filters anything, a `Custom` event of type `MemoryCapabilityClaimsFiltered` lists the affected ids. The classifier is exported as `isSelfCapabilityClaim`, `containsSelfCapabilityClaim` and `stripSelfCapabilityClaims`.
