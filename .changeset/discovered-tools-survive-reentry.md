---
"@reactive-agents/reasoning": patch
---

Tools found with `discover-tools` now stay offered for the rest of the run. Before, every strategy entry emptied the run's discovered set, so a hook follow-up pass, a reflexion sub-pass or a strategy re-entry dropped them and the model had to discover them again. Sub-agents still start with an empty set, and separate runs still do not share discoveries.
