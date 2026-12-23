---
"@reactive-agents/tools": patch
---

shell-execute under `allowlistMode: "classifier"`: a command that runs `gh` or `gws` now gets that CLI's stored-login environment (config dir, keyring D-Bus), and programs installed in host bin directories (`bun`, `uv`, `cargo`, `go`) resolve instead of exiting 127; HOME stays confined and strict mode is unchanged. A single trailing heredoc keeps its newlines (the full text is still scanned for denial; an unquoted body may not expand `$`). `.config/gh` and `.config/gws` are now secret paths for the file tools and the shell path guard.
