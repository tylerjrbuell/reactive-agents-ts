---
"@reactive-agents/cortex": minor
---

Saved prompts can be exported and imported. In Lab → Prompts, **Export all** (or **Export n selected** after ticking rows, or a row's download button) saves a versioned `cortex-prompts` JSON file with each prompt's name, text, type, tags, tools, MCP servers and run settings; use counts and ids are left out. **Import** takes a file or pasted text and shows a preview first: which prompts are new, which would be skipped, saved under a new name ("name (2)") or replace a saved prompt (its use count stays), and which attached tools, MCP servers, strategies or providers this machine does not have (they stay on the prompt and are reported). MCP servers are matched by name, since ids differ between machines. The import is all or nothing, and an invalid, oversize, newer-version or hostile file is refused with a plain reason. New routes: `POST /api/prompts/export`, `/api/prompts/import/preview` and `/api/prompts/import`.
