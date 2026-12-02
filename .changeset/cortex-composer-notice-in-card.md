---
"@reactive-agents/cortex": patch
---

Cortex chat: the composer notice (for example "Provider openai, model gpt-4o applies to your next message" after /provider) is now the first row inside the composer card, so it matches the card's width and can no longer cover the To-do dock. Chat toasts sit just below the measured chat header, so the usage meter, Export and Trace stay uncovered, including when the header wraps on a narrow screen. The Costs page no longer overflows the viewport at 390px, and the Evals "New set name" field no longer pushes its Add button out of the set column.
