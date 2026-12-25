---
"@reactive-agents/cortex": patch
---

The Lab and desk can now choose a tool posture, and "Edit and rerun" restores the run's recorded agent settings.

The Tools section of the agent panel (Lab builder, desk bar) shows the posture picker, and the posture travels in the run body, so a desk or Lab run records and enforces it like a chat does. "Edit and rerun" used to copy about 29 of the run's settings back into the Lab builder and silently dropped the rest (tool posture, thinking, workspace, MCP servers, sub-agents, output schema, grounding, fabrication guard, judgment, skills, guardrails, persona, timeout, documents and more). It now reads the stored run through the same function saved agents and chats use. A run that opted out of asking before risky tools records that, so the rerun keeps it. A test fails when a new agent-config field has no decision for run bodies.
