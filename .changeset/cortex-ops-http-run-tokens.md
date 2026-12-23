---
"@reactive-agents/cortex": minor
---

Cortex serves its typed ops over HTTP: `GET /api/ops` lists the ops a token may call and `POST /api/ops/:id` runs one. Every request needs a token, even on loopback: a per-run token (read-only runs read; other runs read and write; never destructive, which answers `approval_required`), the user token file `<data dir>/token` (created with mode 0600), `CORTEX_TOKEN`, or the browser cookie. Child tokens can only narrow their parent's scopes; tokens expire and are revoked with their run.
