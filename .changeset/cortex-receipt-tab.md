---
"@reactive-agents/cortex": patch
---

The chat inspector has a dedicated Receipt tab next to Context, Steps and Run trace, so a turn's run receipt is easy to find. It replaces the Receipt section that sat at the bottom of the Run trace tab, shows the same receipt card as the run view, reads "No receipt for this run" when there is none, and stays mounted once opened so switching tabs never flashes "Loading the receipt".
