---
"@reactive-agents/a2a": minor
---

Align `@reactive-agents/a2a` with A2A v1.0:

- Bump `A2A_PROTOCOL_VERSION` and `generateAgentCard()` default `protocolVersion` to `"1.0.0"`.
- Serve and discover `/.well-known/agent-card.json` first while keeping `/.well-known/agent.json` and `/agent/card` as backwards-compatible fallbacks.
- Accept `SendMessage` and `SendStreamingMessage` JSON-RPC methods alongside legacy `message/send` and `message/stream` without changing `tasks/get` or `tasks/cancel`. Add optional `protocolVersion?: "1.0.0" | "0.3.0"` on `ClientConfig`.
- Add RFC 7515 compact JWS and detached Agent Card signature helpers (`signAgentCardCompact`, `verifyAgentCardCompact`, `signAgentCard`, `verifyAgentCard`) supporting `ES256`, `RS256`, and `EdDSA` using `node:crypto`, plus optional `signingKey` on `A2AHttpServerOptions` and `signatureVerification` on `AgentEgressConfig`.
