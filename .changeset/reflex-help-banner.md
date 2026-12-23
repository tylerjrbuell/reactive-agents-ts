---
"@reactive-agents/cli": patch
---

`rax reflex --help`, `-h` and `help` now print a `rax reflex` banner and usage instead of the `rax autonomic` one. The banner notes that `rax autonomic` is a deprecated alias; the alias still prints its deprecation notice on stderr and shows the same help.
