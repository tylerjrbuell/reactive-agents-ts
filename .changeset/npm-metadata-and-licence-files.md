---
"@reactive-agents/react": patch
"@reactive-agents/svelte": patch
"@reactive-agents/vue": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/a2a": patch
"@reactive-agents/runtime-shim": patch
---

npm pages are complete: the React, Svelte, Vue and ui-core packages now declare their MIT licence, repository, homepage and issue tracker; `@reactive-agents/a2a` has a description; 20 packages that published without a LICENSE file now ship one. `@reactive-agents/runtime-shim` states its real Node floor, `>=22.5.0` (it read `>=22.5.0 || >=20.0.0`, which npm treats as Node 20; the package needs `node:sqlite`).
