---
"@reactive-agents/cortex": patch
---

Lab browser QA fixes. Drawers (prompt editor, import) are no longer hidden under the top bar, and a drawer opens focused on its first field. Esc on a dirty drawer or prompt editor now shows "Discard changes?" instead of closing it silently or losing the dialog, and the confirm sits above popups so its buttons are clickable. The prompt picker focuses its search box, scrolls the inline editor into view, and no longer treats a click in its own dialogs as an outside click. Toolsets show an MCP server by name, the Variables list pluralizes "1 agent · 1 prompt", and confirm buttons no longer use uppercase mono labels.
