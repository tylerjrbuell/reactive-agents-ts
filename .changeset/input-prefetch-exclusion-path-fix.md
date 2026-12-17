---
"@reactive-agents/reasoning": patch
---

Input prefetch no longer treats `no` inside a file path or URL as an exclusion cue. A path such as `.../gateway-no-reply-silence/a.txt` earlier in a task falsely suppressed prefetch of the files named after it (#342). Real cues ("do not read X", "no need to read X", "without reading X") still exclude the file.
