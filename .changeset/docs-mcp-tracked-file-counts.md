---
"@reactive-agents/docs-mcp": patch
---

The bundled docs show the test-file count and the package-and-app total instead of "(count unavailable)".

The content build reads `testFiles` and `grandTotal` from the tracked `apps/docs/src/data/metrics-cache.json` when that file carries them as numbers. When it does not, the "(count unavailable)" text still stands in, so the build runs in either state. It still reads no gitignored file.
