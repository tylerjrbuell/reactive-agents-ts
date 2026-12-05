---
"reactive-agents": patch
---

Docs and README first-run fixes from the new-user audit of 0.20.1. The README Quick Start now works on Node (it sets `"type": "module"` and names the file and run commands). The Ollama cookbook creates the `notes.md` its Step 4 reads. Corrected claims: an unset context profile is picked from the model (not the `large` tier); Ollama tags, quantization and context sizes; `web-search` needs a search key; `.withReceiptSigning({ privateKeyJwk })`; `result.metadata` examples log the four fields instead of the whole object; the quickstart separates the scaffold and manual paths and no longer needs a `.env` for Ollama on Node.
