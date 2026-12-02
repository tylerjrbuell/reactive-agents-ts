---
"@reactive-agents/tools": patch
---

A JSON array that a model sends as a string to an `array` parameter is no longer wrapped as a one-item array when it does not parse. Tool-argument healing now parses a valid array string, repairs one whose only defect is mismatched closers (`"x"]}` for `"x"}]`) when every item has the declared object type, and otherwise leaves the string alone. Input validation then fails with the parse position, the reason and a short excerpt, for example `Parameter "pages": your JSON array does not parse (at char 2637: expected "," or "]" after an array item, near "..."). Send the array itself, not a string.`, so the model can fix its JSON instead of being told "item 0 is string". A `[`-led string that does not parse is no longer comma-split. A truncated array is not closed. Plain comma lists are unchanged. `repairJsonLenient` takes an optional `{ swapMismatchedClosers }` (default off).
