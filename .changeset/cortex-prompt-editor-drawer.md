---
"@reactive-agents/cortex": patch
---

The saved-prompt editor in Lab > Prompts no longer overflows the screen. It opens as a right-side drawer with its own scroll and a sticky Save / Cancel footer, and the prompt list stays visible behind it. Name, Type, the prompt text (with a live character and token estimate and the detected `{{variables}}`) and Tags are always open; Tools and Run settings are collapsible sections that show a one-line summary and a count when closed. Closing with unsaved changes asks first, Esc closes, Ctrl or Cmd+Enter saves, and a prompt now needs a name to be saved.
