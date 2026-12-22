/**
 * Lenient JSON at the provider boundary. Small local models make purely
 * syntactic slips (a ```json fence, a trailing comma) that cost a retry pass
 * for no semantic reason. This is the one canonical repair; schema decoding
 * still validates the result.
 */

/** Remove commas that directly precede `}` or `]`, never touching string literals. */
const stripTrailingCommas = (text: string): string => {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") {
        i++;
        if (i < text.length) out += text[i]!;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
};

/** Strip a leading and trailing Markdown code fence, with or without a language tag. */
const stripFence = (text: string): string =>
  text
    .trim()
    .replace(/^```[A-Za-z0-9_-]*[ \t]*\r?\n?/, "")
    .replace(/\r?\n?```$/, "")
    .trim();

/** Slice from the first `{`/`[` to the last matching closer, when present. */
const sliceOutermost = (text: string): string => {
  const open = text.search(/[{[]/);
  if (open < 0) return text;
  const close = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  return close > open ? text.slice(open, close + 1) : text;
};

/**
 * Parse JSON, tolerating fenced output, prose around the outermost object or
 * array, and trailing commas. Strict `JSON.parse` runs first, so valid input is
 * returned unchanged. Throws (like `JSON.parse`) when repair does not help.
 */
export const parseJsonLenient = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (strictError) {
    try {
      return JSON.parse(stripTrailingCommas(sliceOutermost(stripFence(text))));
    } catch {
      throw strictError;
    }
  }
};
