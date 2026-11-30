---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

`agent.serveMCP({ transport: 'stdio' })` serves the agent over stdio, for MCP hosts that spawn a command (Claude Desktop, Claude Code, Cursor). It returns `{ stop() }` once connected. Options: `name`, `description`, `toolName`, and `stdin`/`stdout` streams (default `process.stdin`/`process.stdout`). stdout carries protocol messages only, so send logs to stderr or pass a dedicated `stdout` stream. Over stdio the tool name, default description and decline message match the HTTP transport, because both transports use one executor. New exported types: `ServeMcpStdioOptions`, `ServeMcpStdioHandle`. `ServeMcpOptions` gains an optional `transport: 'http'`.
