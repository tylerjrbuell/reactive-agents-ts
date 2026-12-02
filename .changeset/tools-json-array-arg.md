---
"@reactive-agents/tools": patch
---

Tool input validation now parses a JSON-encoded array string for an `array` parameter instead of comma-splitting it. A model that sends `pages: "[{\"content\": \"a, b\"}]"` gets one object through, not string fragments. The parse reuses the package's lenient JSON repair, so a trailing comma or single quotes still repair. A plain list such as `"a,b"` is still comma-split. A truncated or malformed array string also falls back to the comma split.
