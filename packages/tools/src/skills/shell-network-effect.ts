/**
 * Deterministic effect classification for `curl` and `wget`.
 *
 * Extracted from `shell-command-effect.ts` so `shell-command-effect.ts` stays
 * compact and under the file-size ceiling. Pure leaf module.
 */
import type { ToolEffect } from "../read-only.js";

/** Minimal verdict shape shared with `shell-command-effect.ts`. */
export interface NetworkEffectVerdict {
  readonly effect: ToolEffect;
  readonly rule: string;
  readonly reason: string;
  readonly liftable?: boolean;
}

const CURL_BAD_LONG_RE =
  /^--(data|form|upload-file|remote-name|json|post|post-data|post-file|output-document|directory-prefix|config|netrc|cookie-jar|trace|input-file)/;
const WGET_BAD_LONG_RE =
  /^--(data|form|upload-file|output|remote-name|json|post|post-data|post-file|output-document|directory-prefix|config|netrc|cookie-jar|dump-header|trace|input-file)/;
const CURL_BAD_SHORT_CHARS = new Set(["d", "F", "T", "O", "K", "n", "c"]);
const WGET_BAD_SHORT_RE = /^-[A-Za-z]*[OPrmi]/;

interface ParsedNetworkArgs {
  readonly bad: boolean;
  readonly outputPaths: readonly string[];
}

function parseCurlArgs(args: readonly string[]): ParsedNetworkArgs {
  const outputPaths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("@") || /=@/.test(a)) return { bad: true, outputPaths };
    if (a === "--output") {
      const target = args[++i];
      if (target === undefined || target === "") return { bad: true, outputPaths };
      if (target !== "/dev/null" && target !== "-") outputPaths.push(target);
      continue;
    }
    if (a.startsWith("--output=")) {
      const target = a.slice("--output=".length);
      if (target === "") return { bad: true, outputPaths };
      if (target !== "/dev/null" && target !== "-") outputPaths.push(target);
      continue;
    }
    if (a === "--dump-header") {
      const target = args[++i];
      if (target !== "/dev/null" && target !== "-") return { bad: true, outputPaths };
      continue;
    }
    if (a.startsWith("--dump-header=")) {
      const target = a.slice("--dump-header=".length);
      if (target !== "/dev/null" && target !== "-") return { bad: true, outputPaths };
      continue;
    }
    if (a.startsWith("--")) {
      const m = /^--(?:request|method)(?:=(.*))?$/.exec(a);
      if (m !== null) {
        const method = m[1] !== undefined ? m[1] : args[++i] ?? "";
        if (!/^(get|head)$/i.test(method)) return { bad: true, outputPaths };
        continue;
      }
      if (CURL_BAD_LONG_RE.test(a)) return { bad: true, outputPaths };
      continue;
    }
    if (!a.startsWith("-") || a === "-") continue;

    // Short flag cluster (e.g. `-s`, `-sSL`, `-XPOST`, `-so`, `-ocommits.json`, `-sD-`)
    for (let c = 1; c < a.length; c++) {
      const f = a[c]!;
      if (f === "X") {
        const method = a.slice(c + 1) || args[++i] || "";
        if (!/^(get|head)$/i.test(method)) return { bad: true, outputPaths };
        break;
      }
      if (f === "o") {
        const rest = a.slice(c + 1);
        const target = rest !== "" ? rest : args[++i];
        if (target === undefined || target === "") return { bad: true, outputPaths };
        if (target !== "/dev/null" && target !== "-") outputPaths.push(target);
        break;
      }
      if (f === "D") {
        const rest = a.slice(c + 1);
        const target = rest !== "" ? rest : args[++i];
        if (target !== "/dev/null" && target !== "-") return { bad: true, outputPaths };
        break;
      }
      if (CURL_BAD_SHORT_CHARS.has(f)) return { bad: true, outputPaths };
    }
  }
  return { bad: false, outputPaths };
}

function parseWgetArgs(args: readonly string[]): ParsedNetworkArgs {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("@") || /=@/.test(a)) return { bad: true, outputPaths: [] };
    if (a.startsWith("--")) {
      const m = /^--(?:request|method)(?:=(.*))?$/.exec(a);
      if (m !== null) {
        const method = m[1] !== undefined ? m[1] : args[++i] ?? "";
        if (!/^(get|head)$/i.test(method)) return { bad: true, outputPaths: [] };
        continue;
      }
      if (WGET_BAD_LONG_RE.test(a)) return { bad: true, outputPaths: [] };
      continue;
    }
    if (!a.startsWith("-") || a === "-") continue;
    const x = a.indexOf("X");
    if (x > 0) {
      const method = a.slice(x + 1) || args[++i] || "";
      if (!/^(get|head)$/i.test(method)) return { bad: true, outputPaths: [] };
      continue;
    }
    if (WGET_BAD_SHORT_RE.test(a)) return { bad: true, outputPaths: [] };
  }
  return { bad: false, outputPaths: [] };
}

/**
 * Classify `curl` or `wget`. Pure GET/HEAD classifies as `"read"` (when
 * `allowNetworkRead !== false`). `curl` GET/HEAD with `-o`/`--output <path>`
 * delegates path confinement to `writePaths`, classifying workspace-confined
 * outputs as `"write"` and escaping outputs as `"destructive"`.
 */
export function classifyNetworkCommand(
  name: "curl" | "wget",
  args: readonly string[],
  options: {
    readonly inCommandSub: boolean;
    readonly allowNetworkRead: boolean;
    readonly writePaths: (paths: readonly string[], what: string) => NetworkEffectVerdict;
  },
): NetworkEffectVerdict {
  const parsed = name === "curl" ? parseCurlArgs(args) : parseWgetArgs(args);
  if (parsed.bad) {
    return {
      effect: "destructive",
      rule: `network-write:${name}`,
      reason: `${name} sends data, reads a file, or writes a file`,
    };
  }
  if (options.inCommandSub) {
    return {
      effect: "destructive",
      rule: `command-substitution-network:${name}`,
      reason: `${name} inside command substitution injects untrusted remote text`,
    };
  }
  if (parsed.outputPaths.length > 0) {
    const writeVerdict = options.writePaths(parsed.outputPaths, `${name} -o`);
    if (!options.allowNetworkRead && writeVerdict.effect === "write") {
      return {
        effect: "unknown",
        rule: `network:${name}`,
        reason: `${name} reaches the network`,
        liftable: true,
      };
    }
    return writeVerdict;
  }
  return options.allowNetworkRead
    ? {
        effect: "read",
        rule: `network-read:${name}`,
        reason: `${name} performs a read-only GET/HEAD request`,
      }
    : {
        effect: "unknown",
        rule: `network:${name}`,
        reason: `${name} reaches the network`,
        liftable: true,
      };
}
