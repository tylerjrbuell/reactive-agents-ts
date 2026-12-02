---
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/reasoning": patch
---

Reactive intelligence: the controller config now reaches the controller's decisions. Before, `.withReactiveIntelligence({ controller: { earlyStop: false } })` replaced the whole default `controller` object, so strategy switching and the tool-failure redirect went off too and no controller ran at all. When the controller did run, it ignored its config and early stop still fired. Now each `controller` key merges over its default on its own. `earlyStop: false` turns off only early stop, and the controller honors its config for every decision. A new `controller.toolFailureRedirect` flag (default `true`) turns off the tool-failure redirect, which nudges the model after the same tool fails twice in a row. A config with every controller key off still composes no controller, as before. `resolveControllerConfig()` returns the controller a config composes and the decisions it may fire. The kernel's unused `meta.entropy.controllerConfig` field is removed: nothing wrote it, and the controller layer now holds the agent's flags.
