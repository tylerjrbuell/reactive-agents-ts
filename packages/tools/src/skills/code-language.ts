/**
 * code-execute language contract: which `language` labels run, how an
 * unlabeled call is resolved, and the text that names what is supported.
 *
 * An unlabeled call runs as JavaScript (the documented default) unless the
 * source is unmistakably Python: at least one Python-only line and no
 * JavaScript-only marker. Then it runs as Python and the result says so
 * (`languageNote`), so the choice is never silent.
 */

/** Language a code-execute call runs in. */
export type CodeLanguage = "js" | "python";

/** `language` labels that run as JavaScript/TypeScript under Bun. */
const JS_TS_LANGUAGES: ReadonlySet<string> = new Set(["javascript", "typescript", "js", "ts"]);
/** `language` labels that run as Python 3 under the host `python3`. */
const PYTHON_LANGUAGES: ReadonlySet<string> = new Set(["python", "python3", "py"]);

/** The supported labels, for refusal text. */
export const SUPPORTED_LANGUAGES_TEXT =
  "Supported: language 'javascript' or 'typescript' (Bun, the default) and 'python' (Python 3).";

/** Lines only Python writes: `def f(x):`, `import x as y`, `from x import y`, block headers ending in `:`, bare `print(`. */
const PYTHON_LINE_RE =
  /^\s*(?:(?:async\s+)?def\s+\w+\s*\(.*\)\s*(?:->.*)?:\s*$|import\s+[\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*\s*$|from\s+[\w.]+\s+import\s+|(?:if|elif|for|while|with|try|except|else|finally|class)\b[^{;]*:\s*$|print\()/;
/** Markers only JavaScript/TypeScript writes. */
const JS_MARKER_RE = /\b(?:const|let|var)\s+[\w{[]|\bfunction\b|=>|console\.|===|!==|\brequire\(|;\s*$/m;

/** True when unlabeled `code` is unmistakably Python (see module comment). */
export function looksLikePython(code: string): boolean {
  if (JS_MARKER_RE.test(code)) return false;
  return code.split("\n").some((line) => PYTHON_LINE_RE.test(line));
}

/** How the `language` arg resolved. */
export type LanguageResolution =
  | { readonly kind: "supported"; readonly language: CodeLanguage; readonly detected: boolean }
  | { readonly kind: "unsupported"; readonly label: string };

/**
 * Resolve the `language` arg. A known label wins. No label (or an empty one)
 * runs as JavaScript, or as Python when {@link looksLikePython} says so
 * (`detected: true`). Any other label is unsupported.
 */
export function resolveLanguage(raw: unknown, code: string): LanguageResolution {
  const label = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (label === "") {
    return looksLikePython(code)
      ? { kind: "supported", language: "python", detected: true }
      : { kind: "supported", language: "js", detected: false };
  }
  if (JS_TS_LANGUAGES.has(label)) return { kind: "supported", language: "js", detected: false };
  if (PYTHON_LANGUAGES.has(label)) return { kind: "supported", language: "python", detected: false };
  return { kind: "unsupported", label: String(raw) };
}

/** Result note when the language was detected, not labeled. */
export const DETECTED_PYTHON_NOTE =
  "language was not set; the code is Python (Python-only syntax, no JavaScript), so it ran with Python 3. " +
  "Set language: 'python' explicitly next time.";

/** Python: `ModuleNotFoundError: No module named 'x'`. */
const PY_MISSING_MODULE_RE = /ModuleNotFoundError: No module named '([^']+)'/;
/** Bun: `Cannot find package 'x'` / `Cannot find module 'x'`. */
const JS_MISSING_MODULE_RE = /Cannot find (?:package|module) ['"]([^'"]+)['"]/;

/**
 * Hint for a missing third-party library, or `""` when the error is not one.
 * code-execute installs nothing: only the language's built-in modules exist.
 */
export function missingModuleHint(language: CodeLanguage, error: string): string {
  if (language === "python") {
    const name = PY_MISSING_MODULE_RE.exec(error)?.[1];
    return name === undefined
      ? ""
      : ` Module '${name}' is not installed: only the Python 3 standard library is available (no third-party packages). ` +
          "For tables use the csv and statistics modules, or plain lists and dicts.";
  }
  const name = JS_MISSING_MODULE_RE.exec(error)?.[1];
  // A relative or absolute specifier is a missing file, not a missing package.
  if (name === undefined || name.startsWith(".") || name.startsWith("/")) return "";
  return (
    ` Package '${name}' is not installed: only Node.js and Bun built-in modules are available (no npm packages). ` +
    "Use built-ins such as node:fs and node:path, or plain JavaScript."
  );
}
