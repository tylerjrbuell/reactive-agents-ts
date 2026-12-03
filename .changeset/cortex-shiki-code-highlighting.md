---
"@reactive-agents/cortex": patch
---

Code blocks in Cortex are syntax-highlighted. Every place that renders markdown (chat answers, run results, skills) now colours fenced code with Shiki, the same engine the docs site uses.

- Languages: TypeScript, TSX, JavaScript, JSX, JSON, Bash, Python, YAML, SQL, diff, HTML, CSS, Svelte, Markdown, Rust and Go, with the usual short names (`ts`, `js`, `sh`, `py`, `yml`, `md`, `rs`). A block in any other language, or with no language, renders as plain text as before.
- The highlighter, its two colour themes and each language load only when a block first needs them, so pages without code download nothing extra.
- Colours follow the light and dark themes without re-highlighting, and every colour meets WCAG AA contrast on the code block background.
- While a reply streams, the block still being written stays plain and is coloured when its fence closes. Blocks over 50,000 characters stay plain.
- Highlighting only recolours text that was already sanitised; the copy button and the language label are unchanged.
