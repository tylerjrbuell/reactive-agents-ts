---
"@reactive-agents/tools": minor
---

File tools and `shell-execute` accept additional roots beside the workspace, each read-only or read-write. `withAdditionalRoots([{ path, access: "read" | "read-write" }], fn)` (or the `additionalRootsSlot` run slot) grants them; with none, the workspace stays the only root. `file-read`, `list-directory` and `grep` read any allowed root. `file-write` and `file-edit` write only to read-write roots, and a symlink cannot carry a write into a read-only root. In a read-only root, `shell-execute` runs only read programs (`cat`, `ls`, `head`, `tail`, `wc`, `grep`, `diff`, `stat`, `file`, `du`) with no output redirect.

`~` and `~/x` now mean the user's home directory, in the file tools and in the shell. Such a path is allowed when it lands inside an allowed root, for example a workspace at the home directory. The shell runs with a scratch `HOME`, so the command runs with the real home path written in. `~user`, `~+`, `~-` and a `~` next to a quote are refused. File tools used to read `~/x` as a folder named `~` inside the root.

Path refusals now say what the path resolved to and list the allowed roots with their access. They also name the option a developer uses to grant another directory.
