/**
 * Where Cortex applies the framework's URL secret rule (`redactUrlSecrets` from `@reactive-agents/runtime`):
 * the params of an agent export and the stored config of a chat's JSON export. The rule itself (what counts
 * as a secret in userinfo, a query value or a path segment) lives in the framework; this module only walks
 * the places Cortex holds a URL and writes the `{{secret.URL_SECRET}}` placeholder (a name to define on the
 * target, never a value). Pure.
 */
import { redactUrlSecrets as frameworkRedact } from "@reactive-agents/runtime";
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";

/** What replaces a secret path segment, query value or userinfo in a Cortex export. */
export const URL_SECRET_PLACEHOLDER = "{{secret.URL_SECRET}}";

/**
 * `s` with its URL secrets replaced by the placeholder, and whether any was. The framework rule rebuilds the
 * URL through `new URL`, which percent-encodes a `{{name}}` template placeholder the user wrote in the path
 * (`/v1/%7B%7Bname%7D%7D`), and the placeholder would then never resolve. Those are set aside under inert
 * markers around the call and put back verbatim.
 */
export const redactUrlSecrets = (s: string): { readonly value: string; readonly redacted: boolean } => {
  const held: string[] = [];
  const shielded = s.replace(/\{\{[^{}]*\}\}/g, (m) => `zph${held.push(m) - 1}z`);
  const r = frameworkRedact(shielded, { placeholder: URL_SECRET_PLACEHOLDER });
  if (held.length === 0) return r;
  return { value: r.value.replace(/zph(\d+)z/g, (m, i: string) => held[Number(i)] ?? m), redacted: r.redacted };
};

/**
 * The build params of an export with URL secrets replaced where Cortex holds a URL: a saved MCP server's
 * endpoint, a remote agent tool's URL, a document's source. `notes` names each place, for the export's
 * "not in the export" list (the value itself is never named).
 */
export function redactExportParams(params: BuildCortexAgentParams): { readonly params: BuildCortexAgentParams; readonly notes: readonly { readonly setting: string; readonly call: string; readonly detail: string }[] } {
  const notes: { setting: string; call: string; detail: string }[] = [];
  const note = (setting: string, call: string): void => {
    notes.push({ setting, call, detail: `The URL had a credential in it. The export has the placeholder ${URL_SECRET_PLACEHOLDER}; put the real value in on the target.` });
  };
  const mcpConfigs = params.mcpConfigs?.map((c) => {
    const r = typeof c.endpoint === "string" ? redactUrlSecrets(c.endpoint) : undefined;
    if (!r?.redacted) return c;
    note(`MCP server ${c.name} URL`, "withMCP");
    return { ...c, endpoint: r.value };
  });
  const agentTools = params.agentTools?.map((t) => {
    if (t.kind !== "remote") return t;
    const r = redactUrlSecrets(t.remoteUrl);
    if (!r.redacted) return t;
    note(`Remote agent ${t.toolName} URL`, "withRemoteAgent");
    return { ...t, remoteUrl: r.value };
  });
  const documents = params.documents?.map((d) => {
    const r = redactUrlSecrets(d.source);
    if (!r.redacted) return d;
    note(`Document source ${r.value}`, "withDocuments");
    return { ...d, source: r.value };
  });
  return {
    params: {
      ...params,
      ...(mcpConfigs ? { mcpConfigs } : {}),
      ...(agentTools ? { agentTools } : {}),
      ...(documents ? { documents } : {}),
    },
    notes,
  };
}

/**
 * Every string in `value` (deep) with URL secrets replaced; how many strings changed. Objects and arrays are
 * rebuilt, never mutated.
 */
export function redactUrlSecretsDeep(value: unknown): { readonly value: unknown; readonly count: number } {
  let count = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = redactUrlSecrets(v);
      if (r.redacted) count++;
      return r.value;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value), count };
}
