import { agentImportNotes, importAgentFile, type AgentImportNote } from "$lib/agent-export.js";
import { builderConfigFromImport, type BuilderAgentConfig } from "$lib/lab-builder.js";
import { planNeedsAttention, type VariablesPlanView } from "$lib/variables-transfer.js";

/** What reading an agent file produced: the Builder config, what did not carry over, and the variables plan when it needs a decision. */
export type AgentImportReading =
  | { readonly ok: true; readonly config: BuilderAgentConfig; readonly notes: AgentImportNote[]; readonly plan?: VariablesPlanView }
  | { readonly ok: false; readonly error: string };

/**
 * The one import flow behind the Lab header Import and the panel Import: the server reads the
 * file (Open Agent Spec, plain AgentConfig, or an old raw Cortex config) over
 * `POST /api/agent-config/import`, and the result loads over `defaults`. The caller shows
 * `AgentImportNotes` when `notes` or `plan` is set, else a success toast.
 *
 * @param text - The file's text.
 * @param defaults - Builder defaults the imported fields merge over.
 * @param fetchImpl - Injectable for tests.
 */
export async function readAgentImport(
  text: string,
  defaults: BuilderAgentConfig,
  fetchImpl?: Parameters<typeof importAgentFile>[1],
): Promise<AgentImportReading> {
  const r = await importAgentFile(text, fetchImpl);
  if (!r.ok) return r;
  const plan = r.value.variablesPlan && planNeedsAttention(r.value.variablesPlan) ? r.value.variablesPlan : undefined;
  return { ok: true, config: builderConfigFromImport(defaults, r.value), notes: agentImportNotes(r.value), ...(plan ? { plan } : {}) };
}
