# trust/

Cryptographic identity, behavioral guardrails, and answer verification.

Run each command from the repo root. **No key** means the example is in the offline suite and runs
on the test provider.

| #   | Run                                                  | Shows                                                                     | No key |
| --- | ---------------------------------------------------- | ------------------------------------------------------------------------- | ------ |
| 11  | `bun run apps/examples/src/trust/11-identity.ts`     | Ed25519 certificates, signature checks, roles, delegation, revocation      | Not in the offline suite; makes no model call |
| 12  | `bun run apps/examples/src/trust/12-guardrails.ts`   | Behavioral contracts (denied tools) and the kill switch (pause, resume)    | ✅     |
| 13  | `bun run apps/examples/src/trust/13-verification.ts` | `.withVerification()`: semantic entropy, fact decomposition, cross-checks  | ✅     |

Run the offline ones: `bun run apps/examples/index.ts --offline --filter trust`
